import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import mime from "mime";

import type { ByteRangeSource } from "./ByteRangeSource";

const DEFAULT_MIME_TYPE = "application/octet-stream";

/**
 * `ByteRangeSource` for a fully-present local file.
 *
 * The size is stat'ed lazily by `whenReady()`, so constructing a source never
 * blocks playback setup and a missing file surfaces as a normal read error.
 */
export default class LocalByteRangeSource implements ByteRangeSource {
  private size = 0;
  private readyPromise: Promise<void> | null = null;

  constructor(public readonly path: string) {}

  get totalLength(): number {
    return this.size;
  }

  get mimeType(): string {
    return mime.getType(this.path) ?? DEFAULT_MIME_TYPE;
  }

  get destroyed(): boolean {
    return false;
  }

  whenReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = stat(this.path).then(
        ({ size }) => {
          this.size = size;
          LOGGER.debug({ path: this.path, totalLength: size }, "Using local byte range source");
        },
        (error: unknown) => {
          this.readyPromise = null;
          throw error;
        }
      );
    }
    return this.readyPromise;
  }

  prefixEnd(): number {
    return this.size;
  }

  async ensureRange(_start: number, _end: number, _signal?: AbortSignal): Promise<void> {}

  async *readRange(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    await this.whenReady();

    const from = clampBoundary(start, this.size);
    const to = clampBoundary(end, this.size);
    if (to <= from) return;

    const stream = createReadStream(this.path, { start: from, end: to - 1, signal });
    try {
      for await (const chunk of stream) {
        yield chunk;
      }
    } finally {
      stream.destroy();
    }
  }

  async dispose(): Promise<void> {}
}

function clampBoundary(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(0, Math.trunc(value)));
}
