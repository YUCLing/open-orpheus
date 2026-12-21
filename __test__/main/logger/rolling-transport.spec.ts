import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import transport from "../../../src/main/logger/rolling-transport";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "open-orpheus-transport-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("rolling transport", () => {
  it("forwards complete NDJSON lines into the sink", async () => {
    const stream = await transport({
      logDir: dir,
      runStamp: "2026-12-21_09-00-00-000",
      limits: { summaryIntervalMs: 100000 },
      onWarning: () => {},
    });

    stream.write('{"level":30,"msg":"one"}\n');
    stream.write('{"level":30,"msg":"two"}\n');
    stream.end();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const text = readFileSync(join(dir, "latest.ndjson"), "utf8");
    expect(text).toContain('"one"');
    expect(text).toContain('"two"');
  });

  it("waits for the sink to close when the transport is ended", async () => {
    const stream = await transport({
      logDir: dir,
      runStamp: "2026-12-21_09-00-00-000",
      limits: { summaryIntervalMs: 100000 },
      onWarning: () => {},
    });
    const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
    for (let i = 0; i < 20; i++) {
      stream.write(JSON.stringify({ level: 30, msg: `line-${i}` }) + "\n");
    }
    stream.end();
    await closed;

    const text = readFileSync(join(dir, "latest.ndjson"), "utf8");
    for (let i = 0; i < 20; i++) expect(text).toContain(`line-${i}`);
  });
});
