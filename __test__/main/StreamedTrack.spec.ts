import { beforeEach, describe, expect, it, vi } from "vitest";

import { installLoggerStub } from "../helpers/globals";

const hoisted = vi.hoisted(() => {
  class FakeStreamer {
    totalLength = 4096;
    mimeType = "audio/mp4";
    path = "/tmp/stream/abc.audio";
    destroyed = false;
    destroyCalls: string[] = [];
    destroyGate: Promise<void> | null = null;
    readonly listeners = new Map<string, Array<(event: { data: unknown }) => void>>();
    createReadStream = vi.fn(async function* () {
      yield Buffer.from("track-bytes");
    });

    constructor(readonly url: string) {
      instances.set(url, this);
    }

    on(event: string, listener: (event: { data: unknown }) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, data?: unknown) {
      for (const listener of this.listeners.get(event) ?? []) {
        listener({ data });
      }
    }

    async whenReady() {}
    prefixEnd() {
      return 1024;
    }
    async ensureRange() {}
    async *readRange() {
      yield Buffer.from("range");
    }

    destroy(): Promise<void> {
      this.destroyCalls.push(this.url);
      this.destroyed = true;
      return this.destroyGate ?? Promise.resolve();
    }
  }

  const instances = new Map<string, FakeStreamer>();
  const cache = {
    calls: [] as Array<{
      songId: string;
      chunks: string;
      info: Record<string, unknown>;
    }>,
    gate: Promise.resolve(),
    failure: null as Error | null,
  };
  return { FakeStreamer, instances, cache };
});

const cache = hoisted.cache;

vi.mock("../../src/main/audio/OnlineStreamer", () => ({
  OnlineStreamer: hoisted.FakeStreamer,
}));

vi.mock("../../src/main/cache", () => ({
  playCacheManager: {
    async cacheTrackFromStream(
      songId: string,
      chunks: AsyncIterable<Uint8Array>,
      info: Record<string, unknown>
    ) {
      const chunksOut: Buffer[] = [];
      for await (const chunk of chunks) chunksOut.push(Buffer.from(chunk));
      if (cache.failure) throw cache.failure;
      await cache.gate;
      cache.calls.push({ songId, chunks: Buffer.concat(chunksOut).toString(), info });
    },
  },
}));

const logger = installLoggerStub();

import { StreamedTrack } from "../../src/main/audio/StreamedTrack";

function track(overrides: Partial<ConstructorParameters<typeof StreamedTrack>[0]> = {}) {
  return new StreamedTrack({
    url: "url-a",
    songId: "song-a",
    md5: "md5",
    bitrate: 320000,
    playInfoStr: "{}",
    ...overrides,
  });
}

beforeEach(() => {
  hoisted.instances.clear();
  cache.calls = [];
  cache.gate = Promise.resolve();
  cache.failure = null;
  logger.error.mockClear();
});

describe("StreamedTrack", () => {
  it("exposes the underlying byte range source", async () => {
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    await t.whenReady();
    expect(t.path).toBe(streamer.path);
    expect(t.totalLength).toBe(4096);
    expect(t.mimeType).toBe("audio/mp4");
    expect(t.prefixEnd()).toBe(1024);
    await expect(t.ensureRange(0, 10)).resolves.toBeUndefined();
    expect(t.readRange(0, 10)).toBeDefined();
  });

  it("forwards progress and error events to its options", () => {
    const onProgress = vi.fn();
    const onError = vi.fn();
    track({ onProgress, onError });
    const streamer = hoisted.instances.get("url-a")!;

    streamer.emit("progress", { loaded: 10, total: 100 });
    const error = new Error("network failed");
    streamer.emit("error", error);

    expect(onProgress).toHaveBeenCalledWith(10, 100);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it("waits for the cache copy to finish before destroying the streamer", async () => {
    let release!: () => void;
    cache.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    streamer.emit("complete");
    const disposal = t.dispose();
    await Promise.resolve();

    expect(streamer.destroyCalls).toEqual([]);

    release();
    await disposal;

    expect(cache.calls).toEqual([
      {
        songId: "song-a",
        chunks: "track-bytes",
        info: {
          md5: "md5",
          bitrate: 320000,
          playInfoStr: "{}",
          volumeGain: 0,
          fileSize: 4096,
        },
      },
    ]);
    expect(streamer.destroyCalls).toEqual(["url-a"]);
  });

  it("destroys the streamer synchronously when no cache copy is pending", () => {
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    const disposal = t.dispose();

    expect(streamer.destroyCalls).toEqual(["url-a"]);
    return disposal;
  });

  it("skips caching when disposed before completion", async () => {
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    await t.dispose();
    streamer.emit("complete");
    await Promise.resolve();

    expect(cache.calls).toEqual([]);
    expect(streamer.createReadStream).not.toHaveBeenCalled();
  });

  it("logs a cache failure without breaking disposal", async () => {
    cache.failure = new Error("disk full");
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    streamer.emit("complete");
    await expect(t.dispose()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalled();
    expect(streamer.destroyCalls).toEqual(["url-a"]);
  });

  it("is safe to dispose twice", async () => {
    const t = track();
    const streamer = hoisted.instances.get("url-a")!;

    await Promise.all([t.dispose(), t.dispose()]);
    await t.dispose();

    expect(streamer.destroyCalls).toEqual(["url-a"]);
  });
});
