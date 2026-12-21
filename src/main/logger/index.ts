import { ipcMain } from "electron";
import pino, { LogFn } from "pino";

import { log as logDir } from "../folders";
import { createErrorSerializer, REDACT_PATHS } from "./errors";
import { formatLogTimestamp, LATEST_LOG_NAME } from "./files";

let isQuitting = false;
void import("../lifecycle").then((v) =>
  v.events.on("quitting", () => {
    isQuitting = true;
  })
);

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
type LogLevel = (typeof LOG_LEVELS)[number];

const LOG_LEVEL_VALUES: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
};

const LOG_FORMATS = ["auto", "json", "pretty"] as const;
type LogFormat = (typeof LOG_FORMATS)[number];

interface ConfigWarning {
  variable: string;
  value: string;
  fallback: string;
}

/** Invalid logger configuration falls back to safe defaults, never to a crash. */
const configWarnings: ConfigWarning[] = [];

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function readLevel(name: string, fallback: LogLevel): LogLevel {
  const raw = envValue(name);
  if (raw === undefined) return fallback;

  const normalized = raw.toLowerCase();
  if ((LOG_LEVELS as readonly string[]).includes(normalized)) return normalized as LogLevel;

  configWarnings.push({ variable: name, value: raw, fallback });
  return fallback;
}

function readFormat(): LogFormat {
  const raw = envValue("OPEN_ORPHEUS_LOG_FORMAT");
  if (raw === undefined) return "auto";

  const normalized = raw.toLowerCase();
  if ((LOG_FORMATS as readonly string[]).includes(normalized)) return normalized as LogFormat;

  configWarnings.push({
    variable: "OPEN_ORPHEUS_LOG_FORMAT",
    value: raw,
    fallback: "auto",
  });
  return "auto";
}

/** Return the level that enables the most records. */
function mostVerbose(levels: LogLevel[]): LogLevel {
  return levels.reduce((most, level) =>
    LOG_LEVEL_VALUES[level] < LOG_LEVEL_VALUES[most] ? level : most
  );
}

// `OPEN_ORPHEUS_LOG_LEVEL` is the default for both sinks; the sink-specific
// variables override it, even when they are more verbose.
const globalLevel = readLevel("OPEN_ORPHEUS_LOG_LEVEL", "info");
const consoleLevel = readLevel("OPEN_ORPHEUS_LOG_LEVEL_CONSOLE", globalLevel);
const fileLevel = readLevel("OPEN_ORPHEUS_LOG_LEVEL_FILE", globalLevel);
const consoleEnabled = consoleLevel !== "silent";
const fileEnabled = fileLevel !== "silent";
const consoleFormat = consoleEnabled ? readFormat() : "auto";

const activeLevels = [
  ...(consoleEnabled ? [consoleLevel] : []),
  ...(fileEnabled ? [fileLevel] : []),
];
// Pino filters at the logger level before the transports, so the base level
// must be the most verbose active sink and each transport filters its own.
const loggerLevel: LogLevel = activeLevels.length === 0 ? "silent" : mostVerbose(activeLevels);

/** Log directory. Resolved here on the main thread; the transport worker never imports Electron. */
const runStamp = formatLogTimestamp(new Date());

/**
 * Shared with the file-pipeline filter worker: 1 keeps `name: "app"` records
 * (Netease Cloud Music's own logs), 0 drops them from the file only.
 */
const appLogToFileFlag = new SharedArrayBuffer(4);
const appLogToFileView = new Int32Array(appLogToFileFlag);

export function setAppLogToFile(enabled: boolean): void {
  Atomics.store(appLogToFileView, 0, enabled ? 1 : 0);
}

const transport: (pino.TransportTargetOptions | pino.TransportPipelineOptions)[] = [];

if (fileEnabled) {
  transport.push({
    level: fileLevel,
    pipeline: [
      {
        target: "open-orpheus/app-log-filter",
        options: { enabled: appLogToFileFlag },
      },
      {
        target: "open-orpheus/file-rolling",
        options: {
          logDir,
          latestName: LATEST_LOG_NAME,
          runStamp,
        },
      },
    ],
  });
}

if (consoleEnabled) {
  const pretty = consoleFormat === "pretty" || (consoleFormat === "auto" && process.stdout.isTTY);
  transport.push(
    pretty
      ? { target: "pino-pretty", level: consoleLevel, options: {} }
      : { target: "pino/file", level: consoleLevel, options: { destination: 1 } }
  );
}

const stream = transport.length > 0 ? pino.transport({ targets: transport }) : null;

stream?.addListener("error", (e) => {
  // Worker issues when quitting are expected. And we can do nothing about it. It's also noisy to see.
  if (e instanceof Error && e.message.startsWith("the worker") && isQuitting) return;
  try {
    console.log("Log stream error", e);
  } catch {
    // Hmm, we are lost
  }
});

const logger = stream
  ? pino(
      {
        level: loggerLevel,
        serializers: { err: createErrorSerializer() },
        redact: { paths: [...REDACT_PATHS], censor: "[Redacted]" },
      },
      stream
    )
  : pino({ level: "silent" });

for (const warning of configWarnings) {
  logger.warn(warning, "Invalid logger configuration value");
}

/** Upper bound for waiting on the transport to close after `end()`. */
const LOG_CLOSE_TIMEOUT_MS = 10_000;

/**
 * Close the log transport and wait for records already handed to it.
 *
 * `flushSync()` alone only delivers the transport worker's shared-memory
 * buffer; the rolling file transport still writes records asynchronously and
 * closes its sink only when the transport itself ends. Ending the stream
 * drains the worker, runs the transport's `close` callback (which closes the
 * rolling sink), and emits `close` once the worker has exited.
 */
export async function flushLogs(): Promise<void> {
  if (!stream) return;
  const closable = stream as unknown as {
    closed?: boolean;
    destroyed?: boolean;
    once?: (event: string, listener: () => void) => unknown;
    end?: () => void;
    ref?: () => void;
    unref?: () => void;
  };
  if (closable.closed || closable.destroyed) return;

  // A minimal test/mock stream may not expose the ThreadStream lifecycle.
  if (typeof closable.end !== "function") {
    try {
      stream.flushSync();
    } catch (err) {
      // Logging is best effort — never let it keep the app from exiting.
      console.error("Failed to flush logs:", err);
    }
    return;
  }
  const end = closable.end;

  await new Promise<void>((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      closable.unref?.();
      resolvePromise();
    };

    timer = setTimeout(() => {
      console.error("Timed out waiting for the log transport to close");
      finish();
    }, LOG_CLOSE_TIMEOUT_MS);

    // If no `close` listener is available, `end()` has already drained the
    // transport synchronously (ThreadStream does), so there is nothing to wait
    // for.
    if (typeof closable.once === "function") closable.once("close", finish);
    closable.ref?.();
    try {
      end.call(closable);
    } catch (err) {
      // Logging is best effort — never let it keep the app from exiting.
      console.error("Failed to close logs:", err);
      finish();
      return;
    }
    if (typeof closable.once !== "function" || closable.closed || closable.destroyed) finish();
  });
}

ipcMain.on("logger.log", (event, level: string, bindings, ...args: Parameters<LogFn>) => {
  // The preload facade forwards the bindings captured by `child()` (e.g. the
  // `{ name }` injected by the compile-time plugin), so we log through a pino
  // child logger carrying those fields.
  const target =
    bindings && typeof bindings === "object"
      ? logger.child(bindings as Record<string, unknown>)
      : logger;
  (target as unknown as Record<string, LogFn>)[level]?.(...args);
});

export default logger;

declare global {
  /**
   * Global logger instance provided by compile-time injection.
   *
   * It can automatically infer the code context and injects corresponding context information
   * into the log message.
   */
  const LOGGER: typeof logger;
}
