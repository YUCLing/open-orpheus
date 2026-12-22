import { afterEach, describe, expect, it } from "vitest";

import appLogFilter from "../../../src/main/logger/app-log-filter";

const streams: Array<{ end: () => void }> = [];

afterEach(() => {
  for (const stream of streams.splice(0)) stream.end();
});

/** Collect the NDJSON lines emitted by the filter over a short window. */
async function collect(
  stream: AsyncIterable<string> | NodeJS.ReadableStream,
  action: () => void
): Promise<string[]> {
  const lines: string[] = [];
  let pending = "";
  const onData = (chunk: string | Buffer) => {
    pending += chunk.toString();
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    lines.push(...parts);
  };
  (stream as NodeJS.ReadableStream).on("data", onData);
  action();
  await new Promise((resolve) => setTimeout(resolve, 50));
  (stream as NodeJS.ReadableStream).off("data", onData);
  if (pending) lines.push(pending);
  return lines;
}

describe("app log filter transport", () => {
  it("drops Netease Cloud Music app records only while disabled", async () => {
    const flag = new SharedArrayBuffer(4);
    const view = new Int32Array(flag);
    Atomics.store(view, 0, 0);

    const stream = await appLogFilter({ enabled: flag });
    streams.push(stream);

    const lines = await collect(stream, () => {
      stream.write('{"level":30,"name":"app","msg":"ncm one"}\n');
      stream.write('{"level":30,"name":"call","msg":"host one"}\n');
      Atomics.store(view, 0, 1);
      stream.write('{"level":30,"name":"app","msg":"ncm two"}\n');
      Atomics.store(view, 0, 0);
      stream.write('{"level":30,"name":"app","msg":"ncm three"}\n');
    });

    expect(lines).toEqual([
      '{"level":30,"name":"call","msg":"host one"}',
      '{"level":30,"name":"app","msg":"ncm two"}',
    ]);
  });
});
