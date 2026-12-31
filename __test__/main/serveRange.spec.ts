import { describe, expect, it } from "vitest";

import type { ByteRangeSource } from "../../src/main/audio/ByteRangeSource";
import { serveRange } from "../../src/main/audio/serveRange";

type FakeSourceOptions = {
  bytes?: Buffer;
  totalLength?: number;
  destroyed?: boolean;
  whenReadyError?: Error;
};

function fakeSource(options: FakeSourceOptions = {}) {
  const bytes = options.bytes ?? Buffer.from("0123456789");
  let disposed = false;
  const source: ByteRangeSource = {
    path: "/tmp/song.m4a",
    totalLength: options.totalLength ?? bytes.length,
    mimeType: "audio/mp4",
    get destroyed() {
      return disposed || options.destroyed === true;
    },
    async whenReady() {
      if (options.whenReadyError) throw options.whenReadyError;
    },
    prefixEnd: () => bytes.length,
    async ensureRange() {},
    async *readRange(start, end) {
      const chunk = bytes.subarray(start, end);
      if (chunk.length > 0) yield chunk;
    },
    async dispose() {
      disposed = true;
    },
  };
  return source;
}

async function body(response: Response) {
  return Buffer.from(await response.arrayBuffer());
}

/** A source whose `readRange` blocks until its abort signal fires. */
function blockingSource() {
  let aborted: AbortSignal | undefined;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const source: ByteRangeSource = {
    path: "/tmp/song.m4a",
    totalLength: 10,
    mimeType: "audio/mp4",
    destroyed: false,
    async whenReady() {},
    prefixEnd: () => 10,
    async ensureRange() {},
    async *readRange(_start, _end, signal) {
      aborted = signal;
      readStarted();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield Buffer.from("never");
    },
    async dispose() {},
  };
  return { source, started, aborted: () => aborted };
}

describe("serveRange", () => {
  it("serves the whole source as a 200 response", async () => {
    const response = await serveRange(new Request("audio://audio/song"), fakeSource());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("audio/mp4");
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Content-Range")).toBeNull();
    await expect(body(response)).resolves.toEqual(Buffer.from("0123456789"));
  });

  it("serves an explicit byte range as 206", async () => {
    const response = await serveRange(
      new Request("audio://audio/song", { headers: { Range: "bytes=2-4" } }),
      fakeSource()
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Length")).toBe("3");
    expect(response.headers.get("Content-Range")).toBe("bytes 2-4/10");
    await expect(body(response)).resolves.toEqual(Buffer.from("234"));
  });

  it("treats an open-ended range as running to the end", async () => {
    const response = await serveRange(
      new Request("audio://audio/song", { headers: { Range: "bytes=7-" } }),
      fakeSource()
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 7-9/10");
    await expect(body(response)).resolves.toEqual(Buffer.from("789"));
  });

  it("supports a suffix range", async () => {
    const response = await serveRange(
      new Request("audio://audio/song", { headers: { Range: "bytes=-4" } }),
      fakeSource()
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 6-9/10");
    await expect(body(response)).resolves.toEqual(Buffer.from("6789"));
  });

  it("returns 416 for an unsatisfiable range", async () => {
    const response = await serveRange(
      new Request("audio://audio/song", { headers: { Range: "bytes=20-30" } }),
      fakeSource()
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */10");
  });

  it("aborts the source read when the response body is cancelled", async () => {
    const { source, started, aborted } = blockingSource();
    const request = new Request("audio://audio/song");
    expect(request.signal.aborted).toBe(false);

    const response = await serveRange(request, source);
    const reader = response.body!.getReader();
    const read = reader.read().catch((error: unknown) => error);
    await started;

    await reader.cancel();

    expect(aborted()?.aborted).toBe(true);
    await read;
    // The request itself was never aborted; cancellation must not depend on it.
    expect(request.signal.aborted).toBe(false);
  });

  it("returns 410 for a destroyed source", async () => {
    const response = await serveRange(
      new Request("audio://audio/song"),
      fakeSource({ destroyed: true })
    );

    expect(response.status).toBe(410);
  });

  it("returns 500 when the source cannot prepare", async () => {
    const response = await serveRange(
      new Request("audio://audio/song"),
      fakeSource({ whenReadyError: new Error("metadata failed") })
    );

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("metadata failed");
  });
});
