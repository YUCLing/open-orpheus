import { createWriteStream, existsSync, type WriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";

import { DEFAULT_LOG_LIMITS, type LogSinkLimits } from "./constants";
import {
  LATEST_LOG_NAME,
  buildLogRunMetadata,
  compressRoll,
  finalizeRoll,
  formatLogTimestamp,
  isClosedLogFile,
  isTempLogFile,
  nextArchiveName,
  parseLogFileName,
  readLogRunStamp,
  scanLogDir,
} from "./files";

export interface RollingSinkOptions {
  logDir: string;
  latestName?: string;
  /** Per-run timestamp used to name every archive produced by this run. */
  runStamp: string;
  limits?: Partial<LogSinkLimits>;
  /** Receives human-readable warnings (e.g. dropped records, I/O errors). */
  onWarning?: (message: string) => void;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface RecordMetadata {
  bytes: number;
  level?: number;
  name?: string;
  module?: string;
  msg?: string;
  unparseable?: true;
}

export interface SinkSummary {
  large: { count: number; bytes: number; largest: RecordMetadata | null };
  dropped: {
    count: number;
    bytes: number;
    byReason: { sizeCap: number; budget: number };
    sample: RecordMetadata | null;
  };
}

interface ClosedFileInfo {
  name: string;
  size: number;
  time: number;
  suffix: number;
  rolling: boolean;
}

function emptySummary(): SinkSummary {
  return {
    large: { count: 0, bytes: 0, largest: null },
    dropped: { count: 0, bytes: 0, byReason: { sizeCap: 0, budget: 0 }, sample: null },
  };
}

const PREVIEW_LIMIT = 200;

function clipPreview(value: string): string {
  return value.length <= PREVIEW_LIMIT ? value : `${value.slice(0, PREVIEW_LIMIT)}…`;
}

function describeLine(line: string, bytes: number): RecordMetadata {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const meta: RecordMetadata = { bytes };
    if (typeof parsed.level === "number") meta.level = parsed.level;
    if (typeof parsed.name === "string") meta.name = clipPreview(parsed.name);
    if (typeof parsed.module === "string") meta.module = clipPreview(parsed.module);
    const msg = parsed.msg;
    if (typeof msg === "string") meta.msg = clipPreview(msg);
    else if (msg !== undefined) meta.msg = clipPreview(JSON.stringify(msg));
    return meta;
  } catch {
    return { bytes, unparseable: true, msg: clipPreview(line.slice(0, 160)) };
  }
}

function clipForWarning(value: unknown, limit = 200): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}

export class RollingFileSink {
  private readonly logDir: string;
  private readonly latestName: string;
  private readonly latestPath: string;
  private readonly runStamp: string;
  private readonly limits: LogSinkLimits;
  private readonly onWarning: (message: string) => void;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();

  /** In-memory ledger of closed log files (archives and `.rolling` staging). */
  private readonly closed = new Map<string, ClosedFileInfo>();
  private closedBytes = 0;

  private stream: WriteStream | null = null;
  private activeBytes = 0;
  /** Metadata line waiting to be prepended to a fresh active file. */
  private pendingHeader: string | null = null;
  private unavailable = false;
  private closedSink = false;
  private initialized = false;

  private readonly rollingQueue: string[] = [];
  private readonly deferredRolling = new Set<string>();
  private compressingName: string | null = null;
  private compressingSize = 0;
  private compressionRunning = false;
  private compressionPromise: Promise<void> | null = null;
  /** Next archive suffix per run stamp; never rewinds past a pruned archive. */
  private readonly nextArchiveSuffix = new Map<string, number>();

  private summaryTimer: ReturnType<typeof setInterval> | null = null;
  private pendingSummary: SinkSummary = emptySummary();

  constructor(options: RollingSinkOptions) {
    this.logDir = resolve(options.logDir);
    this.latestName = options.latestName ?? LATEST_LOG_NAME;
    this.latestPath = resolve(this.logDir, this.latestName);
    this.runStamp = options.runStamp;
    this.limits = { ...DEFAULT_LOG_LIMITS, ...options.limits };
    this.onWarning = options.onWarning ?? ((message) => console.error(message));
    this.now = options.now ?? (() => Date.now());
  }

  private warn(message: string): void {
    try {
      this.onWarning(message);
    } catch {
      // warnings must never break logging
    }
  }

  private fileInfo(name: string, size: number): ClosedFileInfo {
    const key = parseLogFileName(name);
    return {
      name,
      size,
      time: key?.time ?? Number.NEGATIVE_INFINITY,
      suffix: key?.suffix ?? 0,
      rolling: name.endsWith(".rolling"),
    };
  }

  private addClosed(info: ClosedFileInfo): void {
    const previous = this.closed.get(info.name);
    if (previous) this.closedBytes -= previous.size;
    this.closed.set(info.name, info);
    this.closedBytes += info.size;
  }

  private removeClosed(name: string): void {
    const previous = this.closed.get(name);
    if (!previous) return;
    this.closed.delete(name);
    this.closedBytes -= previous.size;
  }

  /** Re-scan the log directory to refresh the closed-file ledger. */
  private async syncLedger(): Promise<ClosedFileInfo[]> {
    const names = await scanLogDir(this.logDir, this.latestName);
    const seen = new Set<string>();
    const files: ClosedFileInfo[] = [];
    for (const name of names) {
      if (!isClosedLogFile(name)) continue;
      let size = 0;
      try {
        const info = await stat(resolve(this.logDir, name));
        if (!info.isFile()) continue;
        size = info.size;
      } catch {
        continue;
      }
      const info = this.fileInfo(name, size);
      seen.add(name);
      files.push(info);
      this.addClosed(info);
    }
    for (const name of this.closed.keys()) {
      if (!seen.has(name)) this.removeClosed(name);
    }
    files.sort((a, b) => {
      if (a.time !== b.time) return a.time - b.time;
      if (a.suffix !== b.suffix) return a.suffix - b.suffix;
      return a.name.localeCompare(b.name);
    });
    return files;
  }

  private protectedNames(): Set<string> {
    const names = new Set<string>();
    if (this.compressingName) {
      names.add(this.compressingName);
      // Finalizing creates the final archive before it removes the
      // `.rolling` source, so both names can be visible during compression.
      if (this.compressingName.endsWith(".rolling")) {
        names.add(this.compressingName.slice(0, -".rolling".length));
      }
    }
    return names;
  }

  /** A `.rolling` source and its final archive count as one closed log. */
  private archiveBaseName(name: string): string {
    return name.endsWith(".rolling") ? name.slice(0, -".rolling".length) : name;
  }

  private closedFileCount(): number {
    const bases = new Set<string>();
    for (const name of this.closed.keys()) {
      bases.add(this.archiveBaseName(name));
    }
    return bases.size;
  }

  /** Headroom for a compression temp copy while a `.rolling` file is compressed. */
  private extraReserve(): number {
    return this.compressingSize;
  }

  private budgetUsed(incomingBytes = 0): number {
    return this.activeBytes + this.closedBytes + this.extraReserve() + incomingBytes;
  }

  /** Remove oldest closed logs until count and total-byte budget both fit. */
  private async pruneLocked(incomingBytes = 0): Promise<void> {
    const files = await this.syncLedger();
    const protectedNames = this.protectedNames();
    for (const file of files) {
      const overCount = this.closedFileCount() > this.limits.maxArchives;
      const overBytes = this.budgetUsed(incomingBytes) > this.limits.maxTotalBytes;
      if (!overCount && !overBytes) break;
      if (protectedNames.has(file.name)) continue;
      try {
        await unlink(resolve(this.logDir, file.name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") continue;
      }
      this.removeClosed(file.name);
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    try {
      await mkdir(this.logDir, { recursive: true });
    } catch (err) {
      this.unavailable = true;
      this.warn(`Failed to create log directory ${this.logDir}: ${String(err)}`);
      return;
    }

    // Remove temporary outputs left behind by an interrupted compression.
    for (const name of await scanLogDir(this.logDir, this.latestName)) {
      if (isTempLogFile(name)) await unlink(resolve(this.logDir, name)).catch(() => {});
    }

    await this.syncLedger();
    for (const info of [...this.closed.values()].sort(
      (a, b) => a.time - b.time || a.suffix - b.suffix
    )) {
      if (info.rolling) this.rollingQueue.push(info.name);
    }

    let latestExists = false;
    let latestSize = 0;
    let latestTime: number | null = null;
    try {
      const info = await stat(this.latestPath);
      if (info.isFile()) {
        latestExists = true;
        latestSize = info.size;
        latestTime = info.ctimeMs || info.mtimeMs;
      }
    } catch {
      latestExists = false;
    }

    if (latestExists && latestSize > 0) {
      // The leftover active file belongs to the previous run; prefer its own
      // metadata line so it is named with the run that actually wrote it.
      // Legacy files fall back to the file's own timestamp.
      const stamp =
        (await readLogRunStamp(this.latestPath)) ??
        formatLogTimestamp(new Date(latestTime ?? this.now()));
      try {
        const archiveName = this.takeArchiveName(stamp);
        const rollingName = `${archiveName}.rolling`;
        await rename(this.latestPath, resolve(this.logDir, rollingName));
        this.addClosed(this.fileInfo(rollingName, latestSize));
        this.rollingQueue.push(rollingName);
        latestExists = false;
        latestSize = 0;
      } catch (err) {
        this.warn(`Failed to roll previous log at startup: ${String(err)}`);
        // Continue appending to the existing active file.
      }
    }

    this.rollingQueue.sort((a, b) => this.queueSortKey(a) - this.queueSortKey(b));

    try {
      await this.openActive(latestExists ? latestSize : 0);
    } catch (err) {
      this.unavailable = true;
      this.warn(`Failed to open log file ${this.latestPath}: ${String(err)}`);
      return;
    }

    await this.pruneLocked();
    this.kickCompression();
    this.startSummaryTimer();
  }

  private queueSortKey(name: string): number {
    const key = parseLogFileName(name);
    return key ? key.time * 1000 + Math.min(key.suffix, 999) : Number.NEGATIVE_INFINITY;
  }

  private takeArchiveName(stamp: string): string {
    let next = this.nextArchiveSuffix.get(stamp) ?? 0;
    for (const info of this.closed.values()) {
      const key = parseLogFileName(info.name);
      if (!key || formatLogTimestamp(new Date(key.time)) !== stamp) continue;
      next = Math.max(next, key.suffix + 1);
    }
    const archiveName = nextArchiveName(this.logDir, stamp, next);
    const key = parseLogFileName(archiveName);
    this.nextArchiveSuffix.set(stamp, (key?.suffix ?? next) + 1);
    return archiveName;
  }

  private async openActive(seedBytes: number): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      const stream = createWriteStream(this.latestPath, { flags: "a" });
      let settled = false;
      stream.on("error", (err: Error) => {
        this.warn(`Log write stream error: ${String(err)}`);
        if (this.stream === stream) this.stream = null;
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      stream.once("open", () => {
        if (settled) return;
        settled = true;
        this.stream = stream;
        this.activeBytes = seedBytes;
        // A fresh file gets its metadata header with the first record; an
        // existing file already has one (or is a legacy file without it).
        this.pendingHeader = seedBytes === 0 ? buildLogRunMetadata(this.runStamp) : null;
        resolvePromise();
      });
    });
  }

  private pendingHeaderBytes(): number {
    return this.pendingHeader === null ? 0 : Buffer.byteLength(this.pendingHeader, "utf8") + 1;
  }

  private async closeActive(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    if (!stream) return;
    await new Promise<void>((resolvePromise) => {
      stream.once("error", () => resolvePromise());
      stream.end(() => resolvePromise());
    });
  }

  private async reopenIfNeeded(): Promise<void> {
    if (this.stream && !this.stream.destroyed) return;
    let size = 0;
    try {
      size = (await stat(this.latestPath)).size;
    } catch {
      size = 0;
    }
    await this.openActive(size);
  }

  private async appendLine(line: string): Promise<void> {
    await this.reopenIfNeeded();
    const stream = this.stream;
    if (!stream) throw new Error("log stream unavailable");
    const header = this.pendingHeader === null ? "" : `${this.pendingHeader}\n`;
    const chunk = `${header}${line}\n`;
    const bytes = Buffer.byteLength(chunk, "utf8");
    await new Promise<void>((resolvePromise, reject) => {
      stream.write(chunk, (err?: Error | null) => {
        if (err) reject(err);
        else resolvePromise();
      });
    });
    this.activeBytes += bytes;
    this.pendingHeader = null;
  }

  private async rotateLocked(): Promise<boolean> {
    if (this.activeBytes <= 0) return true;
    await this.reportSummaryLocked(false);
    if (this.activeBytes <= 0) return true;
    const size = this.activeBytes;
    await this.closeActive();

    let rollingName: string;
    try {
      const archiveName = this.takeArchiveName(this.runStamp);
      rollingName = `${archiveName}.rolling`;
      await rename(this.latestPath, resolve(this.logDir, rollingName));
    } catch (err) {
      this.warn(`Failed to rotate log file: ${String(err)}`);
      try {
        let size = 0;
        try {
          size = (await stat(this.latestPath)).size;
        } catch {
          size = 0;
        }
        await this.openActive(size);
      } catch (openErr) {
        this.unavailable = true;
        this.warn(`Failed to reopen active log file: ${String(openErr)}`);
      }
      return false;
    }

    this.addClosed(this.fileInfo(rollingName, size));
    this.rollingQueue.push(rollingName);
    this.activeBytes = 0;
    try {
      await this.openActive(0);
    } catch (err) {
      this.unavailable = true;
      this.warn(`Failed to reopen active log file ${this.latestPath}: ${String(err)}`);
      return false;
    }
    await this.pruneLocked();
    this.kickCompression();
    return true;
  }

  private observeLarge(line: string, bytes: number): void {
    if (bytes <= this.limits.largeRecordWarnBytes) return;
    const meta = describeLine(line, bytes);
    this.pendingSummary.large.count++;
    this.pendingSummary.large.bytes += bytes;
    if (!this.pendingSummary.large.largest || bytes > this.pendingSummary.large.largest.bytes) {
      this.pendingSummary.large.largest = meta;
    }
  }

  private recordDropped(reason: "sizeCap" | "budget", line: string, bytes: number): void {
    const meta = describeLine(line, bytes);
    this.pendingSummary.dropped.count++;
    this.pendingSummary.dropped.bytes += bytes;
    this.pendingSummary.dropped.byReason[reason]++;
    if (!this.pendingSummary.dropped.sample || bytes > this.pendingSummary.dropped.sample.bytes) {
      this.pendingSummary.dropped.sample = meta;
    }
  }

  private summaryLine(summary: SinkSummary): string {
    const record: Record<string, unknown> = {
      level: 40,
      time: this.now(),
      name: "logger",
      msg: "Log sink summary",
    };
    if (summary.large.count > 0) {
      record.largeRecords = {
        count: summary.large.count,
        bytes: summary.large.bytes,
        largest: summary.large.largest,
      };
    }
    if (summary.dropped.count > 0) {
      record.droppedRecords = {
        count: summary.dropped.count,
        bytes: summary.dropped.bytes,
        byReason: summary.dropped.byReason,
        sample: summary.dropped.sample,
      };
    }
    return JSON.stringify(record);
  }

  private hasPendingSummary(): boolean {
    return this.pendingSummary.large.count > 0 || this.pendingSummary.dropped.count > 0;
  }

  /** Emit warnings and one compact summary record for the pending counters. */
  private async reportSummaryLocked(allowRotate = true): Promise<void> {
    if (!this.hasPendingSummary() || this.unavailable) return;
    const summary = this.pendingSummary;
    this.pendingSummary = emptySummary();

    if (summary.dropped.count > 0) {
      this.warn(
        `Dropped ${summary.dropped.count} oversized log record(s) (${summary.dropped.bytes} bytes)` +
          `: sizeCap=${summary.dropped.byReason.sizeCap} budget=${summary.dropped.byReason.budget}` +
          ` sample=${clipForWarning(summary.dropped.sample)}`
      );
    }
    if (summary.large.count > 0) {
      this.warn(
        `Observed ${summary.large.count} large log record(s) (${summary.large.bytes} bytes),` +
          ` largest=${summary.large.largest?.bytes ?? 0} sample=${clipForWarning(summary.large.largest)}`
      );
    }

    try {
      const line = this.summaryLine(summary);
      const recordBytes = Buffer.byteLength(line, "utf8") + 1;
      if (recordBytes > this.limits.maxActiveBytes) {
        this.warn("Log sink summary dropped: summary larger than active-file limit");
        return;
      }
      let bytes = recordBytes + this.pendingHeaderBytes();
      if (
        allowRotate &&
        this.activeBytes > 0 &&
        this.activeBytes + bytes > this.limits.maxActiveBytes
      ) {
        if (!(await this.rotateLocked())) {
          this.warn("Log sink summary dropped: could not rotate active log file");
          return;
        }
        bytes = recordBytes + this.pendingHeaderBytes();
      }
      if (this.budgetUsed(bytes) > this.limits.maxTotalBytes) {
        await this.pruneLocked(bytes);
      }
      if (this.budgetUsed(bytes) > this.limits.maxTotalBytes) {
        this.warn("Log sink summary dropped: total log budget reached");
        return;
      }
      await this.appendLine(line);
    } catch (err) {
      this.warn(`Failed to write log sink summary: ${String(err)}`);
    }
  }

  /** Accept one complete NDJSON record line. */
  async writeLine(line: string): Promise<void> {
    if (this.closedSink) return;
    if (!this.initialized) await this.init();
    if (this.unavailable) return;

    const recordBytes = Buffer.byteLength(line, "utf8") + 1;

    await this.mutex.run(async () => {
      if (this.closedSink || this.unavailable) return;

      // A single record larger than the active-file target is dropped even
      // when `maxRecordBytes` is 0 (no extra cap); it must never be written
      // or trigger rotation/pruning that could evict existing logs.
      if (
        recordBytes > this.limits.maxActiveBytes ||
        (this.limits.maxRecordBytes > 0 && recordBytes > this.limits.maxRecordBytes)
      ) {
        this.recordDropped("sizeCap", line, recordBytes);
        return;
      }

      // Reject records that cannot fit the total budget before rotating or
      // pruning anything, so one abnormal record cannot empty older archives.
      if (recordBytes + this.pendingHeaderBytes() > this.limits.maxTotalBytes) {
        this.recordDropped("budget", line, recordBytes);
        return;
      }

      this.observeLarge(line, recordBytes);

      let bytes = recordBytes + this.pendingHeaderBytes();
      if (this.activeBytes > 0 && this.activeBytes + bytes > this.limits.maxActiveBytes) {
        if (!(await this.rotateLocked())) {
          this.recordDropped("budget", line, recordBytes);
          return;
        }
      }

      // Rotation opens a new active file that needs its own metadata header.
      bytes = recordBytes + this.pendingHeaderBytes();
      if (this.budgetUsed(bytes) > this.limits.maxTotalBytes) {
        await this.pruneLocked(bytes);
      }
      if (this.budgetUsed(bytes) > this.limits.maxTotalBytes) {
        this.recordDropped("budget", line, recordBytes);
        return;
      }

      try {
        await this.appendLine(line);
      } catch (err) {
        this.warn(`Failed to write log record: ${String(err)}`);
        return;
      }

      // A record larger than the active-file target gets its own active file
      // and is archived immediately so it never bloats following records.
      if (this.activeBytes > this.limits.maxActiveBytes) {
        await this.rotateLocked();
      }
      this.retryDeferredRolling();
    });
  }

  private kickCompression(): void {
    if (this.compressionRunning) return;
    this.compressionRunning = true;
    this.compressionPromise = this.runCompressionLoop().finally(() => {
      this.compressionRunning = false;
      this.compressionPromise = null;
    });
  }

  private async runCompressionLoop(): Promise<void> {
    while (!this.closedSink) {
      const name = this.rollingQueue.shift();
      if (!name) break;
      if (!existsSync(resolve(this.logDir, name))) {
        this.removeClosed(name);
        this.deferredRolling.delete(name);
        continue;
      }

      const ready = await this.mutex.run(async () => {
        const source = this.closed.get(name);
        if (!source) return false;
        // Protect the source and reserve the worst-case temp copy before
        // pruning; the source itself must never be deleted to make room.
        this.compressingName = name;
        this.compressingSize = source.size;
        if (this.budgetUsed() > this.limits.maxTotalBytes) {
          await this.pruneLocked();
        }
        if (this.budgetUsed() > this.limits.maxTotalBytes) {
          this.compressingName = null;
          this.compressingSize = 0;
          this.deferredRolling.add(name);
          return false;
        }
        return true;
      });
      if (!ready) continue;

      let compressed = false;
      try {
        await compressRoll(this.logDir, name);
        compressed = true;
      } catch (err) {
        this.warn(`Failed to compress log archive ${name}: ${String(err)}`);
        this.deferredRolling.delete(name);
      }

      await this.mutex.run(async () => {
        let archiveSize: number | null = null;
        if (compressed) {
          try {
            // Rename and remove the source while holding the lock, so the
            // ledger never counts both the source and the final archive
            // alongside the full compression reservation.
            archiveSize = await finalizeRoll(this.logDir, name);
            this.deferredRolling.delete(name);
          } catch (err) {
            this.warn(`Failed to finalize log archive ${name}: ${String(err)}`);
            this.deferredRolling.delete(name);
          }
        } else {
          this.deferredRolling.delete(name);
        }
        this.removeClosed(name);
        this.compressingName = null;
        this.compressingSize = 0;
        if (compressed) {
          if (archiveSize !== null) {
            this.addClosed(this.fileInfo(name.replace(/\.rolling$/, ""), archiveSize));
          } else {
            // Reconcile the ledger with whatever the failed finalize left.
            await this.syncLedger();
          }
        }
        try {
          await this.pruneLocked();
        } catch (err) {
          this.warn(`Failed to prune log directory: ${String(err)}`);
        }
        this.retryDeferredRolling();
      });
    }
  }

  private retryDeferredRolling(): void {
    if (this.deferredRolling.size === 0) return;
    for (const name of this.deferredRolling) {
      if (existsSync(resolve(this.logDir, name))) this.rollingQueue.push(name);
      this.deferredRolling.delete(name);
    }
    if (this.rollingQueue.length > 0) this.kickCompression();
  }

  private startSummaryTimer(): void {
    if (this.summaryTimer) return;
    this.summaryTimer = setInterval(() => {
      void this.mutex.run(async () => {
        if (this.closedSink || this.unavailable) return;
        await this.reportSummaryLocked();
        await this.pruneLocked();
        this.retryDeferredRolling();
        this.kickCompression();
      });
    }, this.limits.summaryIntervalMs);
    this.summaryTimer.unref?.();
  }

  /** Flush pending summary/warnings while keeping the active stream open. */
  async flush(): Promise<void> {
    await this.mutex.run(async () => {
      await this.reportSummaryLocked();
    });
  }

  async close(): Promise<void> {
    if (this.closedSink) return;
    this.closedSink = true;
    if (this.summaryTimer) {
      clearInterval(this.summaryTimer);
      this.summaryTimer = null;
    }
    await this.mutex.run(async () => {
      try {
        await this.reportSummaryLocked();
      } catch {
        // best effort
      }
      await this.closeActive();
    });
    if (this.compressionPromise) {
      const running = this.compressionPromise;
      await Promise.race([
        running,
        new Promise<void>((resolvePromise) => {
          const timer = setTimeout(resolvePromise, 500);
          timer.unref?.();
        }),
      ]);
    }
    this.rollingQueue.length = 0;
  }

  // Expose stats for tests/diagnostics.
  get stats(): {
    activeBytes: number;
    largeRecords: number;
    droppedRecords: number;
  } {
    return {
      activeBytes: this.activeBytes,
      largeRecords: this.pendingSummary.large.count,
      droppedRecords: this.pendingSummary.dropped.count,
    };
  }
}
