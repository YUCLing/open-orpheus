import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildLogRunMetadata, readLogRunStamp } from "../../../src/main/logger/files";

const STAMP = "2026-12-21_09-00-00-000";
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "open-orpheus-logfiles-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("log run metadata", () => {
  it("reads the run stamp from the metadata line at the top of a file", async () => {
    const path = join(dir, "latest.ndjson");
    writeFileSync(path, `${buildLogRunMetadata(STAMP)}\n{"msg":"record"}\n`);
    await expect(readLogRunStamp(path)).resolves.toBe(STAMP);
  });

  it("returns null for legacy files without a metadata line", async () => {
    const path = join(dir, "latest.ndjson");
    writeFileSync(path, '{"level":30,"msg":"old record"}\n');
    await expect(readLogRunStamp(path)).resolves.toBeNull();
  });

  it("returns null for malformed metadata, invalid stamps and missing files", async () => {
    const path = join(dir, "latest.ndjson");
    writeFileSync(path, `${JSON.stringify({ kind: "run", runStamp: "not-a-time" })}\n`);
    await expect(readLogRunStamp(path)).resolves.toBeNull();
    writeFileSync(path, "{not json}\n");
    await expect(readLogRunStamp(path)).resolves.toBeNull();
    await expect(readLogRunStamp(join(dir, "missing.ndjson"))).resolves.toBeNull();
  });
});
