import { mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";

import Emittery from "emittery";

import { toError } from "@shared/util/error";
import { client } from "../request";

import ChunkTracker from "./ChunkTracker";
import DownloadScheduler from "./DownloadScheduler";
import StorageManager from "./StorageManager";
import type { ByteRangeSource } from "./ByteRangeSource";

export type OnlineStreamerEvents = {
  progress: { loaded: number; total: number };
  complete: undefined;
  error: Error;
};

export interface StreamerOptions {
  toleranceThreshold?: number;
}

type SourceMetadata = {
  totalLength: number;
  mimeType: string;
};

const DEFAULT_TOLERANCE_THRESHOLD = 512 * 1024;
const DEFAULT_MIME_TYPE = "application/octet-stream";

export class OnlineStreamer extends Emittery<OnlineStreamerEvents> implements ByteRangeSource {
  public static tempDir = join(tmpdir(), "onlinestreamer");
  private static readonly activeTempFiles = new Set<string>();

  public readonly url: string;
  public readonly tempFilePath: string;
  public totalLength = 0;

  private readonly tracker = new ChunkTracker();
  private readonly storage: StorageManager;
  private readonly scheduler: DownloadScheduler;
  private readonly metaAbortController = new AbortController();
  private readonly metaReadyPromise: Promise<void>;
  private readonly emittedErrors = new WeakSet<Error>();
  private _mimeType = DEFAULT_MIME_TYPE;
  private _destroyed = false;

  get destroyed(): boolean {
    return this._destroyed;
  }

  get path(): string {
    return this.tempFilePath;
  }

  get mimeType(): string {
    return this._mimeType;
  }

  static async cleanup() {
    await mkdir(OnlineStreamer.tempDir, { recursive: true });

    const entries = await readdir(OnlineStreamer.tempDir);
    await Promise.all(
      entries.map(async (entry) => {
        const filePath = join(OnlineStreamer.tempDir, entry);
        if (OnlineStreamer.activeTempFiles.has(filePath)) return;

        await rm(filePath, { recursive: true, force: true });
      })
    );
  }

  constructor(url: string, options: StreamerOptions = {}) {
    super();

    this.url = url;
    this.tempFilePath = join(OnlineStreamer.tempDir, `${process.pid}-${randomUUID()}.audio`);
    OnlineStreamer.activeTempFiles.add(this.tempFilePath);
    this.storage = new StorageManager(this.tempFilePath);
    this.scheduler = new DownloadScheduler({
      url,
      toleranceThreshold: options.toleranceThreshold ?? DEFAULT_TOLERANCE_THRESHOLD,
      tracker: this.tracker,
      storage: this.storage,
      getTotalLength: () => this.totalLength,
      onProgress: () => this.emitProgress(),
      onComplete: () => this.emitComplete(),
      onError: (error) => this.emitError(error),
    });

    this.metaReadyPromise = this.prepare();
    this.metaReadyPromise.catch((error: unknown) => this.emitError(toError(error)));
  }

  getDownloadedIntervals() {
    this.assertNotDestroyed();
    return this.tracker.getIntervals();
  }

  /**
   * Length of the contiguous downloaded prefix starting at byte 0.
   *
   * A decoder that reads the sparse temp file directly must not read past
   * this point: bytes beyond it are still zeros until the background worker
   * persists them.
   */
  downloadedPrefixEnd() {
    return this.tracker.getDownloadedEnd(0, this.totalLength);
  }

  prefixEnd(): number {
    return this.downloadedPrefixEnd();
  }

  /** Resolves once the source metadata (total length) is known. */
  async whenReady(): Promise<void> {
    await this.metaReadyPromise;
    this.assertNotDestroyed();
  }

  /**
   * Download `[start, end)` with urgent priority and resolve once the bytes
   * are persisted in the temp file (so a decoder can read them). Aborts when
   * `signal` is aborted or the streamer is destroyed.
   */
  async ensureRangeDownloaded(start: number, end: number, signal?: AbortSignal) {
    this.assertNotDestroyed();
    await this.metaReadyPromise;
    this.assertNotDestroyed();

    const clampedStart = Math.min(Math.max(0, start), this.totalLength);
    const clampedEnd = Math.min(Math.max(0, end), this.totalLength);
    if (clampedEnd <= clampedStart) return;

    const session = this.scheduler.createUrgentSession(signal);
    try {
      const iterator = this.scheduler.streamUrgent(clampedStart, clampedEnd, session.signal);
      // Draining the iterator persists + tracks every chunk (urgent priority).
      while (!(await iterator.next()).done) {
        // no-op
      }
    } finally {
      session.close();
    }
  }

  ensureRange(start: number, end: number, signal?: AbortSignal): Promise<void> {
    return this.ensureRangeDownloaded(start, end, signal);
  }

  async *readRange(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    this.assertNotDestroyed();
    await this.metaReadyPromise;
    this.assertNotDestroyed();

    const range = this.normalizeReadRange(start, end);
    if (range.end <= range.start) return;

    const session = this.scheduler.createUrgentSession(signal);
    let completed = false;
    try {
      yield* this.scheduler.streamUrgent(range.start, range.end, session.signal);
      completed = true;
    } finally {
      if (!completed) session.abort();
      session.close();
    }
  }

  async readBuffer(start?: number, end?: number) {
    this.assertNotDestroyed();
    await this.metaReadyPromise;
    this.assertNotDestroyed();

    const range = this.normalizeReadRange(start, end);
    return this.storage.readBuffer(range.start, range.end);
  }

  createReadStream(start?: number, end?: number) {
    this.assertNotDestroyed();
    return Readable.from(this.createReadStreamIterator(start, end));
  }

  async destroy() {
    if (this._destroyed) return;

    this._destroyed = true;
    LOGGER.debug({ tempFilePath: this.tempFilePath }, "Online streamer destroyed");
    this.metaAbortController.abort(new Error("OnlineStreamer destroyed"));
    this.scheduler.destroy();

    try {
      await this.storage.delete();
    } finally {
      OnlineStreamer.activeTempFiles.delete(this.tempFilePath);
    }
  }

  dispose(): Promise<void> {
    return this.destroy();
  }

  private async prepare() {
    await mkdir(OnlineStreamer.tempDir, { recursive: true });
    await this.storage.open();

    const metadata = await this.fetchMetadata();
    this.totalLength = metadata.totalLength;
    this._mimeType = metadata.mimeType;

    await this.storage.setLength(this.totalLength);
    LOGGER.info({ totalLength: this.totalLength, mimeType: this.mimeType }, "Online stream ready");
    this.scheduler.startBackground();
  }

  private async fetchMetadata(): Promise<SourceMetadata> {
    const headMetadata = await this.fetchHeadMetadata().catch((error: unknown) => {
      LOGGER.debug(
        { err: toError(error) },
        "HEAD metadata request failed, falling back to a range probe"
      );
      return null;
    });
    if (headMetadata) return headMetadata;

    return this.fetchRangeMetadata();
  }

  private async fetchHeadMetadata(): Promise<SourceMetadata | null> {
    const response = await client(this.url, {
      method: "HEAD",
      throwHttpErrors: false,
      signal: this.metaAbortController.signal,
    });

    if (response.statusCode < 200 || response.statusCode >= 400) {
      return null;
    }

    const totalLength = parseContentLength(response.headers["content-length"]);
    if (!totalLength) return null;

    return {
      totalLength,
      mimeType: firstHeaderValue(response.headers["content-type"]) ?? DEFAULT_MIME_TYPE,
    };
  }

  private fetchRangeMetadata(): Promise<SourceMetadata> {
    return new Promise((resolve, reject) => {
      const request = client.stream(this.url, {
        headers: {
          Range: "bytes=0-0",
        },
        retry: { limit: 0 },
        throwHttpErrors: false,
      });

      let settled = false;
      const abortRequest = () => {
        if (settled) return;
        settled = true;
        request.destroy(toError(this.metaAbortController.signal.reason));
        reject(toError(this.metaAbortController.signal.reason));
      };

      this.metaAbortController.signal.addEventListener("abort", abortRequest, {
        once: true,
      });

      request.once("response", (response) => {
        if (settled) return;

        const totalLength =
          parseContentRangeTotal(response.headers["content-range"]) ??
          parseContentLength(response.headers["content-length"]);

        if (response.statusCode < 200 || response.statusCode >= 400) {
          settled = true;
          reject(new Error(`Failed to read source metadata: ${response.statusCode}`));
          request.destroy();
          return;
        }

        if (!totalLength) {
          settled = true;
          reject(new Error("Remote source did not provide a content length"));
          request.destroy();
          return;
        }

        settled = true;
        resolve({
          totalLength,
          mimeType: firstHeaderValue(response.headers["content-type"]) ?? DEFAULT_MIME_TYPE,
        });
        request.destroy();
      });

      request.once("error", (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
  }

  private normalizeReadRange(start?: number, end?: number) {
    const normalizedStart = normalizeBoundary(start ?? 0);
    const normalizedEnd = normalizeBoundary(end ?? this.totalLength);

    if (normalizedStart > normalizedEnd) {
      throw new RangeError("Start must be less than or equal to end");
    }

    return {
      start: clamp(normalizedStart, 0, this.totalLength),
      end: clamp(normalizedEnd, 0, this.totalLength),
    };
  }

  private async *createReadStreamIterator(start?: number, end?: number) {
    this.assertNotDestroyed();
    await this.metaReadyPromise;
    this.assertNotDestroyed();

    const range = this.normalizeReadRange(start, end);
    yield* this.storage.readRange(range.start, range.end);
  }

  private assertNotDestroyed() {
    if (this._destroyed) {
      throw new Error("OnlineStreamer has been destroyed");
    }
  }

  private emitProgress() {
    if (this._destroyed) return;
    void this.emit("progress", {
      loaded: this.tracker.loadedBytes,
      total: this.totalLength,
    }).catch((error: unknown) => LOGGER.error({ err: toError(error) }));
  }

  private emitComplete() {
    if (this._destroyed) return;
    LOGGER.info({ totalLength: this.totalLength }, "Online stream completed");
    void this.emit("complete").catch((error: unknown) => LOGGER.error({ err: toError(error) }));
  }

  private emitError(error: Error) {
    if (this._destroyed) return;
    if (this.emittedErrors.has(error)) return;

    this.emittedErrors.add(error);
    void this.emit("error", error).catch((emitError: unknown) =>
      LOGGER.error({ err: toError(emitError) })
    );
  }
}

export default OnlineStreamer;

function parseContentLength(value: string | string[] | undefined) {
  const text = firstHeaderValue(value);
  if (!text) return null;

  const length = Number.parseInt(text, 10);
  return Number.isFinite(length) && length > 0 ? length : null;
}

function parseContentRangeTotal(value: string | string[] | undefined) {
  const text = firstHeaderValue(value);
  const match = text?.match(/\/(\d+)$/);
  if (!match) return null;

  const length = Number.parseInt(match[1], 10);
  return Number.isFinite(length) && length > 0 ? length : null;
}

function firstHeaderValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value[0];
  return value;
}

function normalizeBoundary(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
