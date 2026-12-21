import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RollingFileSink } from "../../../src/main/logger/rolling-sink";
import { buildLogRunMetadata, formatLogTimestamp } from "../../../src/main/logger/files";

const STAMP = "2026-12-21_09-00-00-000";

let dir = "";

function files(): string[] {
  return readdirSync(dir).sort();
}

function makeSink(limits: Record<string, number> = {}, runStamp = STAMP) {
  const warnings: string[] = [];
  const sink = new RollingFileSink({
    logDir: dir,
    runStamp,
    limits,
    onWarning: (message) => warnings.push(message),
    now: () => 1700000000000,
  });
  return { sink, warnings };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "open-orpheus-sink-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("RollingFileSink", () => {
  it("writes records to latest.ndjson", async () => {
    const { sink } = makeSink();
    await sink.init();
    await sink.writeLine('{"level":30,"msg":"hello"}');
    await sink.flush();
    await sink.close();
    expect(readdirSync(dir)).toEqual(["latest.ndjson"]);
    const lines = readFileSync(join(dir, "latest.ndjson"), "utf8").trim().split("\n");
    // The fresh file starts with its run metadata, followed by the record.
    expect(JSON.parse(lines[0]!)).toEqual({ kind: "run", runStamp: STAMP });
    expect(lines[1]).toBe('{"level":30,"msg":"hello"}');
  });

  it("drops a record larger than maxActiveBytes even when maxRecordBytes is 0", async () => {
    const { sink, warnings } = makeSink({
      maxActiveBytes: 1024,
      largeRecordWarnBytes: 512,
      maxTotalBytes: 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    const huge = JSON.stringify({ level: 30, msg: "y".repeat(2000) });
    await sink.writeLine(huge);
    await sink.flush();
    await sink.close();
    const names = files();
    expect(names.some((n) => n === "latest.ndjson")).toBe(true);
    // A record larger than the active-file target is dropped whole, not rotated.
    expect(names.some((n) => n.endsWith(".ndjson.gz"))).toBe(false);
    expect(readFileSync(join(dir, "latest.ndjson"), "utf8")).not.toContain("y".repeat(2000));
    expect(warnings.some((w) => w.includes("Dropped 1"))).toBe(true);
  });

  it("preserves a large record that fits within maxActiveBytes when maxRecordBytes is 0", async () => {
    const { sink, warnings } = makeSink({
      maxActiveBytes: 4096,
      largeRecordWarnBytes: 512,
      maxTotalBytes: 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    const large = JSON.stringify({ level: 30, msg: "y".repeat(2000) });
    await sink.writeLine(large);
    await sink.flush();
    await sink.close();
    const text = readFileSync(join(dir, "latest.ndjson"), "utf8");
    expect(text).toContain("y".repeat(2000));
    expect(warnings.some((w) => w.includes("Observed 1 large log record"))).toBe(true);
  });

  it("drops records above maxRecordBytes and reports the source", async () => {
    const { sink, warnings } = makeSink({
      maxRecordBytes: 300,
      maxActiveBytes: 1024,
      maxTotalBytes: 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    await sink.writeLine(
      JSON.stringify({ level: 30, name: "app", module: "huge", msg: "z".repeat(500) })
    );
    await sink.flush();
    await sink.close();
    const content = readFileSync(join(dir, "latest.ndjson"), "utf8");
    // The record itself is absent; only the compact summary sample (<=200 chars) remains.
    expect(content).not.toContain("z".repeat(300));
    expect(content).toContain('"module":"huge"');
    expect(warnings.some((w) => w.includes("Dropped 1"))).toBe(true);
    expect(warnings.some((w) => w.includes("huge"))).toBe(true);
    expect(sink.stats.droppedRecords).toBe(0); // reported & reset on flush
  });

  it("clips name and module previews of a dropped record in the summary", async () => {
    const { sink } = makeSink({
      maxRecordBytes: 300,
      maxActiveBytes: 1024,
      maxTotalBytes: 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    const longName = "n".repeat(500);
    const longModule = "m".repeat(500);
    await sink.writeLine(
      JSON.stringify({ level: 30, name: longName, module: longModule, msg: "payload" })
    );
    await sink.flush();
    await sink.close();
    const content = readFileSync(join(dir, "latest.ndjson"), "utf8");
    // The summary keeps bounded previews, never the full field values.
    expect(content).not.toContain(longName);
    expect(content).not.toContain(longModule);
    expect(content).toContain("n".repeat(200));
    expect(content).toContain("m".repeat(200));
  });

  it("rotates before writing a summary that would push latest.ndjson past maxActiveBytes", async () => {
    const { sink } = makeSink({
      maxActiveBytes: 1024,
      maxTotalBytes: 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    await sink.writeLine(JSON.stringify({ level: 30, msg: "a".repeat(700) }));
    // Queue a dropped record so the next summary is large enough to need a rotation.
    await sink.writeLine(JSON.stringify({ level: 30, msg: "b".repeat(1100) }));
    await sink.flush();
    await sink.close();
    await new Promise((r) => setTimeout(r, 150));
    const names = files();
    const latest = readFileSync(join(dir, "latest.ndjson"), "utf8");
    expect(names.some((n) => n.startsWith(STAMP) && n.endsWith(".ndjson.gz"))).toBe(true);
    expect(Buffer.byteLength(latest, "utf8")).toBeLessThanOrEqual(1024);
  });

  it("keeps each run's archives under one timestamp prefix with -N suffixes", async () => {
    const { sink } = makeSink({
      maxActiveBytes: 200,
      maxTotalBytes: 10 * 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    for (let i = 0; i < 30; i++)
      await sink.writeLine(JSON.stringify({ level: 30, msg: `line-${i}` }));
    await sink.close();
    const names = files();
    const archives = names.filter((n) => n.endsWith(".ndjson.gz"));
    expect(archives.length).toBeGreaterThan(0);
    for (const name of archives) expect(name.startsWith(STAMP)).toBe(true);
    // Every rotated file contains the metadata header of the run that wrote it.
    await new Promise((r) => setTimeout(r, 100));
    for (const name of archives) {
      const lines = gunzipSync(readFileSync(join(dir, name)))
        .toString("utf8")
        .trim()
        .split("\n");
      expect(JSON.parse(lines[0]!)).toEqual({ kind: "run", runStamp: STAMP });
      // Only the first line is metadata; rotation is a clean record boundary.
      expect(lines.slice(1).every((line) => JSON.parse(line).kind !== "run")).toBe(true);
    }
  });

  it("keeps incrementing archive suffixes after the first archives were pruned", async () => {
    const { sink } = makeSink({
      maxActiveBytes: 300,
      maxTotalBytes: 10 * 1024 * 1024,
      maxArchives: 5,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    for (let i = 0; i < 12; i++) {
      await sink.writeLine(JSON.stringify({ level: 30, msg: `record-${i}`, pad: "p".repeat(250) }));
    }
    // Let the background compression drain before the sink stops it.
    await new Promise((r) => setTimeout(r, 300));
    await sink.close();
    await new Promise((r) => setTimeout(r, 400));
    const archives = files().filter((n) => n.endsWith(".ndjson.gz"));
    expect(archives.length).toBe(5);
    // The unsuffixed name was pruned and must not be reused as the newest file.
    expect(archives).not.toContain(`${STAMP}.ndjson.gz`);
    expect(archives.some((n) => /-\d+\.ndjson\.gz$/.test(n))).toBe(true);
    const newest = archives
      .map((name) => ({
        name,
        text: gunzipSync(readFileSync(join(dir, name))).toString("utf8"),
      }))
      .find((entry) => entry.text.includes('"msg":"record-11"'));
    expect(newest).toBeDefined();
    // Pruned content is gone; the newest record survived.
    const allText = archives
      .map((name) => gunzipSync(readFileSync(join(dir, name))).toString("utf8"))
      .join("\n");
    expect(allText).not.toContain('"msg":"record-0"');
  });

  it("recovers a previous run's latest.ndjson using its metadata run stamp", async () => {
    const prevRun = formatLogTimestamp(new Date("2026-12-20T08:00:00.000Z"));
    const newerArchive = formatLogTimestamp(new Date("2026-12-21T08:00:00.000Z"));
    writeFileSync(join(dir, `${newerArchive}.ndjson.gz`), gzipSync('{"old":"archive"}'));
    writeFileSync(
      join(dir, "latest.ndjson"),
      `${buildLogRunMetadata(prevRun)}\n{"previous":"run"}\n`
    );
    const { sink } = makeSink({ summaryIntervalMs: 100000 });
    await sink.init();
    await sink.writeLine('{"current":"run"}');
    await sink.flush();
    await sink.close();
    await new Promise((r) => setTimeout(r, 150));
    // The metadata stamp wins over the newer archive timestamp.
    const names = files();
    expect(names.some((n) => n.startsWith(prevRun) && n.endsWith(".ndjson.gz"))).toBe(true);
    expect(names.some((n) => n.startsWith(`${newerArchive}-`))).toBe(false);
  });

  it("writes a metadata header into every fresh active file after rotation", async () => {
    const { sink } = makeSink({
      maxActiveBytes: 180,
      maxTotalBytes: 10 * 1024 * 1024,
      maxArchives: 10,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    for (let i = 0; i < 6; i++)
      await sink.writeLine(JSON.stringify({ level: 30, msg: `line-${i}` }));
    await sink.flush();
    await sink.close();
    await new Promise((r) => setTimeout(r, 100));
    const archives = files().filter((n) => n.endsWith(".ndjson.gz"));
    expect(archives.length).toBeGreaterThan(0);
    for (const name of archives) {
      const lines = gunzipSync(readFileSync(join(dir, name)))
        .toString("utf8")
        .trim()
        .split("\n");
      expect(JSON.parse(lines[0]!)).toEqual({ kind: "run", runStamp: STAMP });
    }
    const latest = readFileSync(join(dir, "latest.ndjson"), "utf8").trim().split("\n");
    expect(JSON.parse(latest[0]!)).toEqual({ kind: "run", runStamp: STAMP });
  });

  it("recovers and compresses a previous run's legacy latest.ndjson using its own timestamp", async () => {
    const prev = formatLogTimestamp(new Date("2026-12-20T08:00:00.000Z"));
    const older = formatLogTimestamp(new Date("2026-12-19T08:00:00.000Z"));
    writeFileSync(join(dir, `${prev}.ndjson.gz`), gzipSync('{"old":"archive"}'));
    writeFileSync(join(dir, `${older}.ndjson.gz`), gzipSync('{"older":"archive"}'));
    const legacyPath = join(dir, "latest.ndjson");
    writeFileSync(legacyPath, '{"previous":"run"}\n');
    const info = statSync(legacyPath);
    const ownStamp = formatLogTimestamp(new Date(info.ctimeMs || info.mtimeMs));
    const { sink } = makeSink({ summaryIntervalMs: 100000 });
    await sink.init();
    await sink.writeLine('{"current":"run"}');
    await sink.flush();
    await sink.close();
    const names = files();
    expect(names.some((n) => n.startsWith(ownStamp) && n.endsWith(".ndjson.gz"))).toBe(true);
    // The current run's records remain in latest.ndjson.
    expect(readFileSync(join(dir, "latest.ndjson"), "utf8")).toContain('"current":"run"');
  });

  it("recovers interrupted .rolling files and removes stale .tmp outputs", async () => {
    const stamp = formatLogTimestamp(new Date("2026-12-20T09:00:00.000Z"));
    const rolling = `${stamp}.ndjson.gz.rolling`;
    writeFileSync(join(dir, rolling), '{"recover":true}\n');
    writeFileSync(join(dir, `${stamp}-1.ndjson.gz.tmp`), "partial");
    writeFileSync(join(dir, "latest.ndjson"), '{"current":1}\n');
    const { sink } = makeSink({ summaryIntervalMs: 100000 });
    await sink.init();
    await sink.flush();
    await sink.close();
    // wait for compression
    await new Promise((r) => setTimeout(r, 200));
    const names = files();
    expect(names).not.toContain(rolling);
    expect(names.some((n) => n.endsWith(".tmp"))).toBe(false);
    expect(names).toContain(`${stamp}.ndjson.gz`);
  });

  it("enforces maxArchives and total byte budget, never touching latest.ndjson", async () => {
    for (let i = 0; i < 8; i++) {
      const stamp = formatLogTimestamp(new Date(Date.UTC(2026, 11, 1, 0, i)));
      writeFileSync(join(dir, `${stamp}.ndjson.gz`), gzipSync("x".repeat(2000)));
    }
    const { sink } = makeSink({
      maxArchives: 3,
      maxTotalBytes: 20 * 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    await sink.close();
    expect(files().filter((n) => n.endsWith(".ndjson.gz")).length).toBe(3);
    expect(files()).toContain("latest.ndjson");
  });

  it("defers compression instead of pruning the .rolling source when the reserve does not fit", async () => {
    const oldStamp = "2026-12-20_08-00-00-000";
    writeFileSync(join(dir, `${oldStamp}.ndjson.gz`), "x".repeat(100));
    const { sink } = makeSink({
      maxActiveBytes: 800,
      maxTotalBytes: 1000,
      maxArchives: 5,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    // Fits the active-file record check, but with the metadata header it pushes
    // the active file over maxActiveBytes and rotates immediately.
    const payload = "record-payload-".padEnd(770, "q");
    await sink.writeLine(JSON.stringify({ level: 30, msg: payload }));
    // Let the immediate rotation for the oversized active file happen first.
    await new Promise((r) => setTimeout(r, 50));
    await sink.close();
    await new Promise((r) => setTimeout(r, 100));
    const rolling = files().find((n) => n.endsWith(".ndjson.gz.rolling"));
    expect(rolling).toBeDefined();
    // The old archive was pruned instead of the file preparing for compression.
    expect(files()).not.toContain(`${oldStamp}.ndjson.gz`);
    expect(readFileSync(join(dir, rolling!)).toString("utf8")).toContain("record-payload-");
  });

  it("protects both the .rolling source and its target archive while compressing", async () => {
    const pairStamp = "2026-12-20_08-00-00-000";
    const oldStamp = "2026-12-19_08-00-00-000";
    const source = `${pairStamp}.ndjson.gz.rolling`;
    const target = `${pairStamp}.ndjson.gz`;
    writeFileSync(join(dir, source), '{"pair":true}\n');
    writeFileSync(join(dir, target), gzipSync('{"pair":true}\n'));
    writeFileSync(join(dir, `${oldStamp}.ndjson.gz`), gzipSync('{"old":true}\n'));
    const { sink } = makeSink({
      maxArchives: 1,
      maxTotalBytes: 10 * 1024 * 1024,
      summaryIntervalMs: 100000,
    });
    const internals = sink as unknown as {
      compressingName: string | null;
      pruneLocked: () => Promise<void>;
    };
    internals.compressingName = source;
    await internals.pruneLocked();
    const names = files();
    // The compressed target and its source are one archive and stay protected;
    // the older archive is pruned to satisfy the count limit.
    expect(names).toContain(source);
    expect(names).toContain(target);
    expect(names).not.toContain(`${oldStamp}.ndjson.gz`);
  });

  it("drops a record that exceeds the total budget", async () => {
    const { sink, warnings } = makeSink({
      maxActiveBytes: 1024,
      maxTotalBytes: 1500,
      summaryIntervalMs: 100000,
    });
    await sink.init();
    await sink.writeLine(JSON.stringify({ level: 30, msg: "a".repeat(500) }));
    await sink.writeLine(JSON.stringify({ level: 30, msg: "b".repeat(500) }));
    await sink.writeLine(JSON.stringify({ level: 30, msg: "c".repeat(500) }));
    await sink.writeLine(JSON.stringify({ level: 30, msg: "d".repeat(3000) }));
    await sink.flush();
    await sink.close();
    expect(warnings.some((w) => w.includes("budget="))).toBe(true);
  });

  it("does not throw when the log directory cannot be created", async () => {
    const file = join(dir, "not-a-dir");
    writeFileSync(file, "x");
    const sink = new RollingFileSink({
      logDir: join(file, "logs"),
      runStamp: STAMP,
      onWarning: () => {},
    });
    await expect(sink.init()).resolves.toBeUndefined();
    await expect(sink.writeLine('{"x":1}')).resolves.toBeUndefined();
    await expect(sink.close()).resolves.toBeUndefined();
  });
});
