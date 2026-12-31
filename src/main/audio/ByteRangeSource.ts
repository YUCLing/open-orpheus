/**
 * A file-backed byte source that may still be downloading.
 *
 * Both consumers of audio data need the same capabilities:
 *  - the media element streams arbitrary HTTP byte ranges (`readRange`);
 *  - the AV3A decode process reads the file by path and paces its progress
 *    (`prefixEnd` / `ensureRange`).
 *
 * A local file and an `OnlineStreamer` temp file both satisfy this contract,
 * so neither consumer needs a source-specific adapter.
 */
export interface ByteRangeSource {
  /** Absolute path to the (possibly sparse/partial) file. */
  readonly path: string;
  /** Total expected file size in bytes, valid once `whenReady` resolves. */
  readonly totalLength: number;
  /** MIME type to advertise when serving this source over HTTP. */
  readonly mimeType: string;
  /** Whether the source has been torn down and cannot be read anymore. */
  readonly destroyed: boolean;
  /** Resolves once metadata needed by the other members is available. */
  whenReady(): Promise<void>;
  /** Contiguous downloaded prefix length starting at byte 0. */
  prefixEnd(): number;
  /** Ensure `[start, end)` is persisted on disk before resolving. */
  ensureRange(start: number, end: number, signal?: AbortSignal): Promise<void>;
  /** Stream the bytes in `[start, end)`. */
  readRange(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  /** Release anything owned by the source. Safe to call more than once. */
  dispose(): Promise<void>;
}
