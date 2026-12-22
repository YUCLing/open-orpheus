import { pipeline, Transform } from "node:stream";

import build from "pino-abstract-transport";

export interface AppLogFilterOptions {
  /** Shared flag: 1 writes Netease Cloud Music's `name: "app"` records, 0 drops them. */
  enabled: SharedArrayBuffer;
}

/**
 * Pino transport that keeps Netease Cloud Music's own renderer log records out
 * of the log file unless the debug setting enables them.
 *
 * Runs in pino's transport worker thread, in a pipeline in front of the rolling
 * file sink. The console sink is a separate target, so console output is not
 * affected. The flag lives in shared memory and is updated from the main thread
 * without restarting the worker.
 */
export default async function appLogFilterTransport(
  options: AppLogFilterOptions
): Promise<ReturnType<typeof build>> {
  const enabled = new Int32Array(options.enabled);

  return build(
    (source) => {
      const filter = new Transform({
        autoDestroy: true,
        objectMode: true,
        transform(chunk: unknown, _enc, callback) {
          if (Atomics.load(enabled, 0) === 0) {
            let name: unknown;
            try {
              if (typeof chunk === "string") name = JSON.parse(chunk)?.name;
              else if (Buffer.isBuffer(chunk)) name = JSON.parse(chunk.toString("utf8"))?.name;
              else if (chunk && typeof chunk === "object")
                name = (chunk as Record<string, unknown>).name;
            } catch {
              // Unparseable lines must reach the sink unchanged so it can report them.
            }
            if (name === "app") {
              callback();
              return;
            }
          }

          if (typeof chunk === "string") this.push(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
          else if (Buffer.isBuffer(chunk)) this.push(chunk);
          else this.push(`${JSON.stringify(chunk)}\n`);
          callback();
        },
      });
      pipeline(source, filter, () => {});
      return filter;
    },
    { enablePipelining: true }
  );
}
