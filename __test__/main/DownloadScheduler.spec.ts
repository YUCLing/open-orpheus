import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { installLoggerStub } from "../helpers/globals";

const hoisted = vi.hoisted(() => ({
  server: null as FakeServer | null,
}));

vi.mock("../../src/main/request", () => ({
  client: {
    stream: (url: string, options: { headers?: Record<string, string> }) =>
      hoisted.server!.stream(url, options),
  },
}));

const logger = installLoggerStub();

import ChunkTracker from "../../src/main/audio/ChunkTracker";
import DownloadScheduler, {
  BACKGROUND_SEGMENT_BYTES,
} from "../../src/main/audio/DownloadScheduler";
import type StorageManager from "../../src/main/audio/StorageManager";

const MiB = 1024 * 1024;

class FakeRequest extends EventEmitter implements AsyncIterable<Buffer> {
  readonly start: number;
  readonly end: number;
  destroyed = false;

  private closed = false;
  private chunks: Buffer[] = [];
  private pending: { resolve: (result: IteratorResult<Buffer>) => void } | null = null;
  private holdGate: Promise<void> | null = null;
  private releaseHold: (() => void) | null = null;

  constructor(rangeHeader: string) {
    super();
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    if (!match) throw new Error(`Unexpected Range header: ${rangeHeader}`);
    this.start = Number.parseInt(match[1]!, 10);
    this.end = Number.parseInt(match[2]!, 10) + 1;
  }

  get rangeHeader(): string {
    return `bytes=${this.start}-${this.end - 1}`;
  }

  get held(): boolean {
    return this.holdGate !== null;
  }

  hold(): void {
    if (this.holdGate) return;
    this.holdGate = new Promise<void>((resolve) => {
      this.releaseHold = resolve;
    });
  }

  release(): void {
    this.releaseHold?.();
  }

  push(chunk: Buffer): void {
    if (this.closed) return;
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve({ value: chunk, done: false });
      return;
    }
    this.chunks.push(chunk);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve({ value: undefined as unknown as Buffer, done: true });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.releaseHold?.();
    this.close();
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    return {
      next: () => {
        if (this.chunks.length > 0) {
          return Promise.resolve({ value: this.chunks.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as Buffer, done: true });
        }
        return new Promise((resolve) => {
          this.pending = { resolve };
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  async waitForHold(): Promise<void> {
    if (this.holdGate) await this.holdGate;
  }
}

class FakeServer {
  readonly body: Buffer;
  readonly requests: FakeRequest[] = [];
  rangeSupported = true;
  chunkSize = 64 * 1024;
  holdMatcher: ((request: FakeRequest) => boolean) | null = null;

  constructor(readonly totalLength: number) {
    this.body = Buffer.alloc(totalLength, 0);
  }

  stream(_url: string, options: { headers?: Record<string, string> }) {
    const request = new FakeRequest(options.headers?.Range ?? "");
    this.requests.push(request);
    if (this.holdMatcher?.(request)) request.hold();

    queueMicrotask(() => {
      if (request.destroyed) {
        request.close();
        return;
      }
      request.emit("response", { statusCode: this.rangeSupported ? 206 : 200 });
      const bodyStart = this.rangeSupported ? request.start : 0;
      const bodyEnd = this.rangeSupported
        ? Math.min(request.end, this.body.length)
        : this.body.length;
      void this.pump(request, bodyStart, bodyEnd);
    });

    return request;
  }

  ranges(): Array<[number, number]> {
    return this.requests.map((request) => [request.start, request.end]);
  }

  private async pump(request: FakeRequest, bodyStart: number, bodyEnd: number) {
    await request.waitForHold();

    let position = bodyStart;
    while (position < bodyEnd && !request.destroyed) {
      const chunkEnd = Math.min(position + this.chunkSize, bodyEnd);
      request.push(this.body.subarray(position, chunkEnd));
      position = chunkEnd;
      await Promise.resolve();
    }

    if (!request.destroyed) request.close();
  }
}

class MemoryStorage {
  readonly buffer: Buffer;

  constructor(length: number) {
    this.buffer = Buffer.alloc(length);
  }

  async write(position: number, chunk: Uint8Array): Promise<void> {
    Buffer.from(chunk).copy(this.buffer, position);
  }

  async *readRange(start: number, end: number): AsyncIterable<Uint8Array> {
    let cursor = start;
    while (cursor < end) {
      const chunkEnd = Math.min(end, cursor + 64 * 1024);
      yield Buffer.from(this.buffer.subarray(cursor, chunkEnd));
      cursor = chunkEnd;
    }
  }

  async readBuffer(start: number, end: number): Promise<Buffer> {
    return Buffer.from(this.buffer.subarray(start, end));
  }
}

function setup(totalLength: number, toleranceThreshold = 512 * 1024) {
  const server = new FakeServer(totalLength);
  hoisted.server = server;
  const tracker = new ChunkTracker();
  const storage = new MemoryStorage(totalLength);
  const onProgress = vi.fn();
  const onComplete = vi.fn();
  const onError = vi.fn();
  const scheduler = new DownloadScheduler({
    url: "https://example.test/song.m4a",
    toleranceThreshold,
    tracker,
    storage: storage as unknown as StorageManager,
    getTotalLength: () => server.totalLength,
    onProgress,
    onComplete,
    onError,
  });
  return { server, tracker, storage, scheduler, onProgress, onComplete, onError };
}

async function readUrgent(scheduler: DownloadScheduler, start: number, end: number): Promise<void> {
  const session = scheduler.createUrgentSession();
  try {
    for await (const _chunk of scheduler.streamUrgent(start, end, session.signal)) {
      // drain
    }
  } finally {
    session.close();
  }
}

beforeEach(() => {
  hoisted.server = null;
  logger.debug.mockClear();
  logger.error.mockClear();
});

describe("DownloadScheduler background priority", () => {
  it("downloads from the beginning in bounded ascending segments when the cursor is unknown", async () => {
    const total = 2.5 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);

    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      [0, BACKGROUND_SEGMENT_BYTES],
      [BACKGROUND_SEGMENT_BYTES, 2 * BACKGROUND_SEGMENT_BYTES],
      [2 * BACKGROUND_SEGMENT_BYTES, total],
    ]);
  });

  it("starts at a mid-track cursor and backfills behind it nearest-first", async () => {
    const total = 4 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);

    await readUrgent(scheduler, 2 * MiB, 2 * MiB + 256 * 1024);
    await readUrgent(scheduler, 2 * MiB, 2 * MiB + 256 * 1024);
    await readUrgent(scheduler, 2 * MiB + 256 * 1024, 2 * MiB + 512 * 1024);
    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      // The repeated and continuing urgent reads confirm the mid-track cursor.
      [2 * MiB, 2 * MiB + 256 * 1024],
      [2 * MiB + 256 * 1024, 2 * MiB + 512 * 1024],
      // Background continues ahead of the cursor in bounded segments.
      [2 * MiB + 512 * 1024, 3 * MiB + 512 * 1024],
      [3 * MiB + 512 * 1024, 4 * MiB],
      // Already-passed prefix is filled nearest-first afterwards.
      [1 * MiB, 2 * MiB],
      [0, 1 * MiB],
    ]);
  });

  it("aborts a stale background segment on a confirmed seek and re-ranks without error", async () => {
    const total = 4 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 0 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    await readUrgent(scheduler, 3 * MiB, 3 * MiB + 256 * 1024);
    await readUrgent(scheduler, 3 * MiB + 256 * 1024, 3 * MiB + 512 * 1024);

    expect(heldBackground!.destroyed).toBe(true);
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      [0, BACKGROUND_SEGMENT_BYTES],
      [3 * MiB, 3 * MiB + 256 * 1024],
      [3 * MiB + 256 * 1024, 3 * MiB + 512 * 1024],
      [3 * MiB + 512 * 1024, 4 * MiB],
      [2 * MiB, 3 * MiB],
      [1 * MiB, 2 * MiB],
      [0, 1 * MiB],
    ]);
  });

  it("does not retarget on a tiny far probe until a nearby read confirms it", async () => {
    const total = 4 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 0 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    await readUrgent(scheduler, 3 * MiB, 3 * MiB + 4096);
    expect(heldBackground!.destroyed).toBe(false);

    await readUrgent(scheduler, 3 * MiB + 4096, 3 * MiB + 8192);
    expect(heldBackground!.destroyed).toBe(true);

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not move the cursor for a tiny far probe on the network path", async () => {
    const total = 4 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 0 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    // Confirm playback at the start, then probe the tail with a tiny read.
    await readUrgent(scheduler, 0, 128 * 1024);
    await readUrgent(scheduler, 3 * MiB, 3 * MiB + 4096);

    heldBackground!.release();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    // After the held prefix segment, background keeps advancing from byte 1 MiB
    // instead of jumping to the probe at 3 MiB.
    expect(server.ranges()).toEqual([
      [0, BACKGROUND_SEGMENT_BYTES],
      [0, 128 * 1024],
      [3 * MiB, 3 * MiB + 4096],
      [1 * MiB, 2 * MiB],
      [2 * MiB, 3 * MiB],
      [3 * MiB + 4096, 4 * MiB],
    ]);
  });

  it("does not move the cursor for a tiny far probe served from cache", async () => {
    const total = 8 * MiB;
    const { server, scheduler, tracker, storage, onComplete, onError } = setup(total);

    // Confirm playback at 3 MiB.
    await readUrgent(scheduler, 3 * MiB, 3 * MiB + 256 * 1024);
    await readUrgent(scheduler, 3 * MiB + 256 * 1024, 3 * MiB + 512 * 1024);

    // Seed a cached far region beyond the cursor so the probe is a cache hit.
    tracker.addInterval(4 * MiB, 4 * MiB + 4096);
    await storage.write(4 * MiB, Buffer.alloc(4096));
    await readUrgent(scheduler, 4 * MiB, 4 * MiB + 4096);

    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    // Without the fix the cursor would have moved to 4 MiB + 4096 and background
    // would start there. It must continue from the confirmed cursor (3 MiB + 512 KiB).
    expect(server.ranges()).toEqual([
      [3 * MiB, 3 * MiB + 256 * 1024],
      [3 * MiB + 256 * 1024, 3 * MiB + 512 * 1024],
      [3 * MiB + 512 * 1024, 4 * MiB],
      [4 * MiB + 4096, 5 * MiB + 4096],
      [5 * MiB + 4096, 6 * MiB + 4096],
      [6 * MiB + 4096, 7 * MiB + 4096],
      [7 * MiB + 4096, 8 * MiB],
      [2 * MiB, 3 * MiB],
      [1 * MiB, 2 * MiB],
      [0, 1 * MiB],
    ]);
  });
});

describe("DownloadScheduler AV3A tail probe", () => {
  it("does not treat the 2 MiB tail probe as a seek when no cursor is known yet", async () => {
    const total = 8 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 0 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    await readUrgent(scheduler, total - 2 * MiB, total);
    expect(heldBackground!.destroyed).toBe(false);

    heldBackground!.release();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      [0, BACKGROUND_SEGMENT_BYTES],
      [total - 2 * MiB, total],
      [1 * MiB, 2 * MiB],
      [2 * MiB, 3 * MiB],
      [3 * MiB, 2 * MiB + 2 * MiB],
      [4 * MiB, 5 * MiB],
      [5 * MiB, 6 * MiB],
    ]);
  });

  it("keeps a confirmed start cursor and ascending background after a tail probe", async () => {
    const total = 8 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 256 * 1024 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    // Playback is confirmed at the start.
    await readUrgent(scheduler, 0, 256 * 1024);
    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    // AV3A probes the last 2 MiB to find a trailing `moov` box.
    await readUrgent(scheduler, total - 2 * MiB, total);
    expect(heldBackground!.destroyed).toBe(false);

    heldBackground!.release();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    // Background continues forward from the start, never backfilling from the tail.
    expect(server.ranges()).toEqual([
      [0, 256 * 1024],
      [256 * 1024, 256 * 1024 + BACKGROUND_SEGMENT_BYTES],
      [total - 2 * MiB, total],
      [1280 * 1024, 2304 * 1024],
      [2304 * 1024, 3328 * 1024],
      [3328 * 1024, 4352 * 1024],
      [4352 * 1024, 5376 * 1024],
      [5376 * 1024, 6 * MiB],
    ]);
  });

  it("ignores repeated identical probe retries and keeps background from the start", async () => {
    const total = 8 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    let heldBackground: FakeRequest | null = null;
    server.holdMatcher = (request) => {
      if (request.start !== 0 || heldBackground) return false;
      heldBackground = request;
      return true;
    };

    scheduler.startBackground();
    await vi.waitFor(() => expect(heldBackground?.held).toBe(true));

    // openUntilReady retries the same tail probe until the moov box is indexed.
    for (let i = 0; i < 4; i += 1) {
      await readUrgent(scheduler, total - 2 * MiB, total);
      expect(heldBackground!.destroyed).toBe(false);
    }

    heldBackground!.release();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      [0, BACKGROUND_SEGMENT_BYTES],
      [total - 2 * MiB, total],
      [1 * MiB, 2 * MiB],
      [2 * MiB, 3 * MiB],
      [3 * MiB, 2 * MiB + 2 * MiB],
      [4 * MiB, 5 * MiB],
      [5 * MiB, 6 * MiB],
    ]);
  });
});

describe("DownloadScheduler range-less server fallback", () => {
  it("consumes a 200 response as the whole file when the first background request starts at 0", async () => {
    const total = 2.5 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);
    server.rangeSupported = false;

    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    // The bounded first request was ignored by the server; the whole body filled the file.
    expect(server.ranges()).toEqual([[0, BACKGROUND_SEGMENT_BYTES]]);
  });

  it("falls back to one whole-file request from 0 when an offset background request gets 200", async () => {
    const total = 4 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);

    await readUrgent(scheduler, 2 * MiB, 2 * MiB + 256 * 1024);
    await readUrgent(scheduler, 2 * MiB + 256 * 1024, 2 * MiB + 512 * 1024);
    server.rangeSupported = false;

    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(server.ranges()).toEqual([
      [2 * MiB, 2 * MiB + 256 * 1024],
      [2 * MiB + 256 * 1024, 2 * MiB + 512 * 1024],
      // First ranked background request was rejected as a partial range.
      [2 * MiB + 512 * 1024, 3 * MiB + 512 * 1024],
      // Then the scheduler switched to the whole-file request.
      [0, 4 * MiB],
    ]);
  });
});

describe("DownloadScheduler urgent reads against background", () => {
  it("serves missing urgent bytes and completes once", async () => {
    const total = 2 * MiB;
    const { server, scheduler, onComplete, onError } = setup(total);

    await readUrgent(scheduler, 0, 128 * 1024);
    scheduler.startBackground();
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(server.ranges()[0]).toEqual([0, 128 * 1024]);
  });
});
