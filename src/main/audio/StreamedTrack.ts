import { toError } from "@shared/util/error";
import { playCacheManager } from "../cache";

import type { ByteRangeSource } from "./ByteRangeSource";
import { OnlineStreamer } from "./OnlineStreamer";

export type StreamedTrackOptions = {
  url: string;
  songId: string;
  md5: string;
  bitrate: number;
  playInfoStr: string;
  onProgress?: (loaded: number, total: number) => void;
  onError?: (error: Error) => void;
};

/**
 * One URL-backed, progressively downloaded track.
 *
 * Owns the `OnlineStreamer` (including its temp file) and the cache copy that
 * starts once the download completes. Disposing waits for an in-flight cache
 * copy to finish reading the temp file before deleting it, so a song switch
 * cannot close the storage handle under the cache writer.
 */
export class StreamedTrack implements ByteRangeSource {
  private readonly streamer: OnlineStreamer;
  private cacheDone: Promise<void> | null = null;
  private disposal: Promise<void> | null = null;
  private disposed = false;

  constructor(private readonly options: StreamedTrackOptions) {
    this.streamer = new OnlineStreamer(options.url);

    this.streamer.on("progress", (event) => {
      this.options.onProgress?.(event.data.loaded, event.data.total);
    });
    this.streamer.on("complete", () => {
      this.startCacheCopy();
    });
    this.streamer.on("error", (event) => {
      if (this.options.onError) {
        this.options.onError(event.data);
      } else {
        LOGGER.error({ err: event.data }, "Streamed track errored");
      }
    });
  }

  get path(): string {
    return this.streamer.path;
  }

  get totalLength(): number {
    return this.streamer.totalLength;
  }

  get mimeType(): string {
    return this.streamer.mimeType;
  }

  get destroyed(): boolean {
    return this.disposed || this.streamer.destroyed;
  }

  whenReady(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Streamed track has been disposed"));
    }
    return this.streamer.whenReady();
  }

  prefixEnd(): number {
    return this.streamer.prefixEnd();
  }

  ensureRange(start: number, end: number, signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Streamed track has been disposed"));
    }
    return this.streamer.ensureRange(start, end, signal);
  }

  readRange(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    if (this.disposed) {
      throw new Error("Streamed track has been disposed");
    }
    return this.streamer.readRange(start, end, signal);
  }

  /**
   * Stop the download and delete the temp file. If the completion cache copy is
   * still reading, deletion waits until that copy finishes. Without a copy the
   * streamer destruction starts synchronously, so callers that retire a track
   * in the background do not pay an extra tick.
   */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;

    this.disposed = true;
    const cacheDone = this.cacheDone;
    this.disposal = cacheDone
      ? cacheDone.then(() => this.streamer.destroy())
      : this.streamer.destroy();
    return this.disposal;
  }

  private startCacheCopy(): void {
    if (this.disposed) return;
    if (!playCacheManager) return;

    const { songId, md5, bitrate, playInfoStr } = this.options;
    const cacheDone = (async () => {
      try {
        await playCacheManager.cacheTrackFromStream(songId, this.streamer.createReadStream(), {
          md5,
          bitrate,
          playInfoStr,
          volumeGain: 0,
          fileSize: this.streamer.totalLength,
        });
        LOGGER.info({ songId, bytes: this.streamer.totalLength }, "Streamed track cached");
      } catch (error) {
        LOGGER.error({ err: toError(error), songId }, "Failed to cache streamed track");
      }
    })();

    this.cacheDone = cacheDone;
    void cacheDone.finally(() => {
      if (this.cacheDone === cacheDone) {
        this.cacheDone = null;
      }
    });
  }
}
