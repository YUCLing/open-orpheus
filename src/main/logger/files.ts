import { existsSync } from "node:fs";
import { createReadStream, createWriteStream } from "node:fs";
import { open, readdir, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const ARCHIVE_SUFFIX = ".ndjson.gz";
const ROLLING_SUFFIX = `${ARCHIVE_SUFFIX}.rolling`;
const TMP_SUFFIX = `${ARCHIVE_SUFFIX}.tmp`;

export const LATEST_LOG_NAME = "latest.ndjson";

export interface LogRunMetadata {
  kind: "run";
  runStamp: string;
}

/** The metadata line that every fresh NDJSON log file starts with. */
export function buildLogRunMetadata(runStamp: string): string {
  return JSON.stringify({ kind: "run", runStamp });
}

/** Recognize a parsed metadata line. Anything else is a regular log record. */
export function isLogRunMetadata(value: unknown): value is LogRunMetadata {
  if (typeof value !== "object" || value === null) return false;
  const parsed = value as Record<string, unknown>;
  return (
    parsed.kind === "run" &&
    typeof parsed.runStamp === "string" &&
    parseLogTimestamp(parsed.runStamp) !== null
  );
}

const MAX_METADATA_LINE_BYTES = 4096;

/**
 * Read the run stamp from the metadata line at the top of a log file.
 *
 * Only the beginning of the file is read, so this stays cheap for an active
 * `latest.ndjson` that has grown large. Returns `null` for legacy files that
 * have no metadata line and for anything that cannot be parsed.
 */
export async function readLogRunStamp(path: string): Promise<string | null> {
  const handle = await open(path, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(MAX_METADATA_LINE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) return null;
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
    if (!firstLine) return null;
    const parsed: unknown = JSON.parse(firstLine);
    return isLogRunMetadata(parsed) ? parsed.runStamp : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

export function formatLogTimestamp(date: Date): string {
  const pad = (value: number, width: number) => value.toString().padStart(width, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}` +
    `_${pad(date.getUTCHours(), 2)}-${pad(date.getUTCMinutes(), 2)}-${pad(date.getUTCSeconds(), 2)}` +
    `-${pad(date.getUTCMilliseconds(), 3)}`
  );
}

/**
 * Parse a log file's sort key from its name. The filename may be a legacy
 * `<timestamp>.ndjson.gz` or a suffixed `<timestamp>-<n>.ndjson.gz`, with an
 * optional `.rolling` / `.tmp` suffix.
 */
export function parseLogFileName(name: string): { time: number; suffix: number } | null {
  let base = name;
  if (base.endsWith(TMP_SUFFIX)) base = base.slice(0, -TMP_SUFFIX.length);
  else if (base.endsWith(ROLLING_SUFFIX)) base = base.slice(0, -ROLLING_SUFFIX.length);
  else if (base.endsWith(ARCHIVE_SUFFIX)) base = base.slice(0, -ARCHIVE_SUFFIX.length);
  else return null;

  const match = base.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{3})(?:-(\d+))?$/);
  if (!match) return null;
  const [, year, month, day, hours, minutes, seconds, ms, suffix] = match;
  return {
    time: Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hours),
      Number(minutes),
      Number(seconds),
      Number(ms)
    ),
    suffix: suffix ? Number(suffix) : 0,
  };
}

/**
 * Inverse of {@link formatLogTimestamp}: parse a log timestamp (without the
 * `.ndjson.gz` extension) back into a Date. Returns `null` if the value is
 * not a valid log timestamp (e.g. a legacy `*.ndjson.gz` file).
 */
export function parseLogTimestamp(value: string): Date | null {
  const key = parseLogFileName(`${value}${ARCHIVE_SUFFIX}`);
  return key ? new Date(key.time) : null;
}

export function isClosedLogFile(name: string): boolean {
  return name.endsWith(ARCHIVE_SUFFIX) || name.endsWith(ROLLING_SUFFIX);
}

export function isTempLogFile(name: string): boolean {
  return name.endsWith(TMP_SUFFIX);
}

export function isArchiveNameTaken(logDir: string, archiveName: string): boolean {
  return (
    existsSync(resolve(logDir, archiveName)) ||
    existsSync(resolve(logDir, `${archiveName}.rolling`))
  );
}

/**
 * Pick the timestamped archive name (appending a `-1`, `-2`, ... suffix if the
 * name is already taken) so no existing archive or pending `.rolling` staging
 * file is ever clobbered. `minSuffix` lets a run keep incrementing past
 * suffixes that were already pruned, so a reused suffix can never sort as the
 * oldest archive of the run. The returned name does not include the
 * `.rolling` staging suffix.
 */
export function nextArchiveName(logDir: string, stamp: string, minSuffix = 0): string {
  const start = Number.isFinite(minSuffix) ? Math.max(0, Math.floor(minSuffix)) : 0;
  for (let i = start; ; i++) {
    const candidate = i === 0 ? `${stamp}${ARCHIVE_SUFFIX}` : `${stamp}-${i}${ARCHIVE_SUFFIX}`;
    if (!isArchiveNameTaken(logDir, candidate)) return candidate;
  }
}

/**
 * Stream-compress a `.ndjson.gz.rolling` staging file into the `.tmp` file
 * next to its final `.ndjson.gz` archive. The caller finalizes it with
 * {@link finalizeRoll} while holding its own lock.
 */
export async function compressRoll(logDir: string, rollingName: string): Promise<void> {
  const target = resolve(logDir, rollingName.replace(/\.rolling$/, ""));
  const temp = `${target}.tmp`;
  try {
    await pipeline(
      createReadStream(resolve(logDir, rollingName)),
      createGzip(),
      createWriteStream(temp)
    );
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

/**
 * Replace the final `.ndjson.gz` archive with the compressed `.tmp` file and
 * remove the `.rolling` staging file. Returns the size of the final archive.
 */
export async function finalizeRoll(logDir: string, rollingName: string): Promise<number> {
  const target = resolve(logDir, rollingName.replace(/\.rolling$/, ""));
  const temp = `${target}.tmp`;
  try {
    // A pre-existing target is a stale leftover; the freshly compressed temp
    // is authoritative, so replace it (Windows rename cannot overwrite).
    if (existsSync(target)) await unlink(target).catch(() => {});
    await rename(temp, target);
    const info = await stat(target);
    await unlink(resolve(logDir, rollingName)).catch(() => {});
    return info.size;
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

/**
 * Stream-compress a `.ndjson.gz.rolling` staging file into its final
 * `.ndjson.gz` archive, then remove the staging file.
 */
export async function finishRoll(logDir: string, rollingName: string): Promise<void> {
  await compressRoll(logDir, rollingName);
  await finalizeRoll(logDir, rollingName);
}

export interface ManagedLogFile {
  name: string;
  size: number;
  sortTime: number;
  sortSuffix: number;
  kind: "rolling" | "archive";
}

export async function scanLogDir(logDir: string, latestName = LATEST_LOG_NAME): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(logDir);
  } catch {
    return [];
  }
  return names.filter(
    (name) => name !== latestName && (isClosedLogFile(name) || isTempLogFile(name))
  );
}

export async function listLogFiles(
  logDir: string,
  latestName = LATEST_LOG_NAME
): Promise<ManagedLogFile[]> {
  const names = await scanLogDir(logDir, latestName);
  const files: ManagedLogFile[] = [];
  for (const name of names) {
    if (!isClosedLogFile(name)) continue;
    let size = 0;
    try {
      const info = await stat(resolve(logDir, name));
      if (!info.isFile()) continue;
      size = info.size;
    } catch {
      continue;
    }
    const key = parseLogFileName(name);
    files.push({
      name,
      size,
      sortTime: key?.time ?? Number.NEGATIVE_INFINITY,
      sortSuffix: key?.suffix ?? 0,
      kind: name.endsWith(ROLLING_SUFFIX) ? "rolling" : "archive",
    });
  }
  return files;
}
