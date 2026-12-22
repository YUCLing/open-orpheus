const STRING_LIMIT = 8192;
const ARRAY_LIMIT = 20;
const MAX_DEPTH = 3;

const SAFE_ERROR_VALUE_KEYS = [
  "code",
  "errno",
  "syscall",
  "statusCode",
  "status",
  "event",
  "name",
  "type",
] as const;

const SAFE_REQUEST_KEYS = ["method", "url", "host", "hostname", "port", "path"] as const;

function clipString(value: string, limit = STRING_LIMIT): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}… (+${value.length - limit} chars)`;
}

function isErrorLike(value: unknown): value is Error {
  return (
    value instanceof Error ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as { message?: unknown }).message === "string" &&
      typeof (value as { stack?: unknown }).stack === "string")
  );
}

/**
 * Project a request options object (e.g. got's resolved RequestOptions) down to
 * a few safe scalar fields. In particular this never touches the TLS
 * certificate authority lists or request bodies attached to the options.
 */
function pickRequest(options: Record<string, unknown>): Record<string, unknown> | undefined {
  const picked: Record<string, unknown> = {};
  for (const key of SAFE_REQUEST_KEYS) {
    const value = options[key];
    if (typeof value === "string" || typeof value === "number") {
      picked[key] = typeof value === "string" ? clipString(value) : value;
    }
  }
  const method = options.method;
  if (method === undefined && picked.method === undefined) {
    const https = options.https;
    if (typeof https === "object" && https !== null) {
      const httpsOptions = https as Record<string, unknown>;
      if (typeof httpsOptions.method === "string") picked.method = httpsOptions.method;
    }
  }
  const url = options.url;
  if (url && typeof url === "object" && !Array.isArray(url)) {
    const urlObj = url as Record<string, unknown>;
    if (typeof urlObj.href === "string" && picked.url === undefined) {
      picked.url = clipString(urlObj.href);
    }
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function safeTimings(value: unknown): Record<string, number> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "number" && Number.isFinite(item)) out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function serializeUnknown(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return clipString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (depth <= 0) return "[Object]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    if (isErrorLike(value)) return serializeError(value, depth - 1, seen);
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out = value
          .slice(0, ARRAY_LIMIT)
          .map((item) => serializeUnknown(item, depth - 1, seen));
        if (value.length > ARRAY_LIMIT) out.push(`… (+${value.length - ARRAY_LIMIT} items)`);
        return out;
      }
      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const key of Object.keys(record)) {
        if (count >= 50) break;
        const item = record[key];
        if (typeof item === "function") continue;
        if (key === "certificateAuthority" || key === "ca" || key === "secureContext") continue;
        const serialized = serializeUnknown(item, depth - 1, seen);
        if (serialized !== undefined) {
          out[key] = serialized;
          count++;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === "object") return "[Object]";
  return "[Unserializable]";
}

function serializeCause(
  error: Error,
  depth: number,
  seen: Set<object>
): Record<string, unknown> | undefined {
  const cause = (error as { cause?: unknown }).cause;
  if (cause === undefined) return undefined;
  if (isErrorLike(cause)) return serializeError(cause, depth - 1, seen);
  const serialized = serializeUnknown(cause, depth - 1, seen);
  if (typeof serialized === "string") return { message: serialized };
  if (serialized && typeof serialized === "object") {
    return { message: JSON.stringify(serialized) };
  }
  return { message: typeof cause === "string" ? cause : JSON.stringify(cause) };
}

/**
 * Serialize an error for logging without copying arbitrary structured
 * properties. In particular got's RequestError carries the full resolved
 * RequestOptions (with the TLS certificate authority chain and request body)
 * on `options`; none of those may reach a log record.
 */
export function serializeError(
  error: Error,
  depth = MAX_DEPTH,
  seen: Set<object> = new Set()
): Record<string, unknown> {
  if (depth <= 0) return { type: error.name, message: "[Max depth]" };
  if (seen.has(error)) return { type: error.name, message: "[Circular]" };
  seen.add(error);
  try {
    const source = error as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {
      type: typeof source.type === "string" ? source.type : error.name,
      message: clipString(error.message),
      stack: error.stack ? clipString(error.stack) : "",
    };
    if (error.name && out.name === undefined) out.name = error.name;

    // Copy only known safe scalar fields.
    for (const key of SAFE_ERROR_VALUE_KEYS) {
      if (key === "name") continue;
      const value = source[key];
      if (typeof value === "string") out[key] = clipString(value);
      else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }

    // Request-related metadata from an Error (not the full options object).
    for (const key of ["method", "url", "host", "hostname", "port"] as const) {
      const value = source[key];
      if (typeof value === "string") out[key] = clipString(value);
      else if (typeof value === "number") out[key] = value;
    }

    const options = source.options;
    if (typeof options === "object" && options !== null && !Array.isArray(options)) {
      const request = pickRequest(options as Record<string, unknown>);
      if (request) out.request = request;
    }

    const timings = safeTimings(source.timings);
    if (timings) out.timings = timings;

    if (typeof source.input === "string" || source.input instanceof URL) {
      out.input = clipString(String(source.input));
    }

    if (Array.isArray(source.errors)) {
      const aggregate = source.errors
        .slice(0, ARRAY_LIMIT)
        .map((item) => (isErrorLike(item) ? serializeError(item, depth - 1, seen) : String(item)));
      if (source.errors.length > ARRAY_LIMIT) {
        aggregate.push(`… (+${source.errors.length - ARRAY_LIMIT} errors)`);
      }
      out.aggregateErrors = aggregate;
    }

    const cause = serializeCause(error, depth, seen);
    if (cause) out.cause = cause;
    return out;
  } finally {
    seen.delete(error);
  }
}

export function createErrorSerializer(): (value: unknown) => unknown {
  return (value: unknown) => {
    if (!isErrorLike(value)) {
      if (value && typeof value === "object") {
        return serializeUnknown(value, MAX_DEPTH, new Set());
      }
      return value;
    }
    const safe = serializeError(value);
    // Preserve extra safe scalar fields callers may attach to an Error
    // (custom enumerable string/number/boolean fields), but never nested trees.
    for (const key of Object.keys(value as unknown as Record<string, unknown>)) {
      if (key in safe) continue;
      const item = (value as unknown as Record<string, unknown>)[key];
      if (typeof item === "string") safe[key] = clipString(item);
      else if (typeof item === "number" && Number.isFinite(item)) safe[key] = item;
      else if (typeof item === "boolean") safe[key] = item;
    }
    return safe;
  };
}

/** pino `redact` paths as defense in depth for error options-shaped records. */
export const REDACT_PATHS = ["*.options.https.certificateAuthority", "*.options.https.ca"] as const;
