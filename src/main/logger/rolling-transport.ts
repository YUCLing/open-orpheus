import build from "pino-abstract-transport";

import { RollingFileSink, type RollingSinkOptions } from "./rolling-sink";

/**
 * Pino transport entry point for the rolling file sink.
 *
 * Runs inside pino's transport worker thread (registered as
 * `open-orpheus/file-rolling` by PinoWorkerPlugin). Receives complete NDJSON
 * lines from the worker's line parser and forwards each record to the sink.
 */
export default async function rollingFileTransport(
  options: RollingSinkOptions
): Promise<ReturnType<typeof build>> {
  const sink = new RollingFileSink(options);
  await sink.init();
  let inFlight: Promise<void> = Promise.resolve();

  return build(
    async function (source) {
      for await (const line of source as AsyncIterable<string>) {
        inFlight = inFlight.then(() => sink.writeLine(line));
        await inFlight;
      }
    },
    {
      parse: "lines",
      close: async () => {
        await inFlight.catch(() => {});
        await sink.close();
      },
    }
  );
}
