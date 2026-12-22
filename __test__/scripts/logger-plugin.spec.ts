import { describe, expect, it } from "vitest";

import LoggerPlugin from "../../tools/forge/plugins/LoggerPlugin";

function runTransform(id: string, code: string) {
  const plugin = LoggerPlugin();
  const transform = plugin.transform as (
    this: unknown,
    code: string,
    id: string
  ) => { code: string } | null;
  return transform.call({}, code, id);
}

const ROOT = process.cwd();

describe("LoggerPlugin folder logger compatibility", () => {
  it("names child loggers relative to the logger's parent directory", () => {
    const id = `${ROOT}/src/main/cache/HttpCacheStorage.ts`;
    const out = runTransform(id, `const x = LOGGER.info("hi");`);
    expect(out?.code).toContain('child({ name: "cache/HttpCacheStorage" })');
    expect(out?.code).toContain('import { default as _logger } from "../logger/index.ts"');
  });

  it("keeps call bindings for registerCallHandler inside calls/", () => {
    const id = `${ROOT}/src/main/calls/download.ts`;
    const code = `registerCallHandler("download.start", () => { LOGGER.info("x"); });`;
    const out = runTransform(id, code);
    expect(out?.code).toContain('child({ name: "call", call: "download.start" })');
  });

  it("does not transform modules inside the logger implementation directory", () => {
    const id = `${ROOT}/src/main/logger/rolling-sink.ts`;
    const out = runTransform(id, `const x = LOGGER.info("internal");`);
    expect(out).toBeNull();
  });

  it("keeps preload logger single-file child naming", () => {
    const plugin = LoggerPlugin({ logger: "src/preload/logger.ts" });
    const transform = plugin.transform as (
      this: unknown,
      code: string,
      id: string
    ) => { code: string } | null;
    const out = transform.call(
      {},
      `const x = LOGGER.info("hi");`,
      `${ROOT}/src/preload/calls/audioplayer.ts`
    );
    expect(out?.code).toContain('child({ name: "calls/audioplayer" })');
  });
});
