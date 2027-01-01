import { createRequire } from "node:module";

/** Operating-system interface link kind. */
export type InterfaceKind = "wifi" | "ethernet" | "unknown";

/** One traceroute hop returned by the native module. */
export interface NativeTracerouteHop {
  ttl: number;
  /** Router that answered this hop; absent (or null) when the hop timed out. */
  router?: string | null;
  /** Round-trip time in ms; absent (or null) when there was no reply. */
  rttMs?: number | null;
  timedOut: boolean;
  /** True when this hop reached the destination with an ICMP Echo Reply. */
  target: boolean;
}

/** The subset of `@open-orpheus/network` the diagnostic calls. */
export interface NativeNetworkBinding {
  classifyInterface(name: string): InterfaceKind;
  classifyInterfaces(): Record<string, InterfaceKind>;
  ping(address: string, timeoutMs: number, signal?: AbortSignal): Promise<number | null>;
  traceroute(
    address: string,
    maxHops: number,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<NativeTracerouteHop[]>;
}

const requireAddon = createRequire(import.meta.url);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load the native module lazily, without any fallback.
 *
 * A missing addon, an architecture mismatch, or a load failure throws. There
 * is deliberately no JS fallback: `network.diagnostic` fails when the native
 * capability is absent.
 */
export function loadNativeNetwork(): NativeNetworkBinding {
  try {
    // The generated loader reports a missing/broken addon by throwing.
    return requireAddon("@open-orpheus/network") as unknown as NativeNetworkBinding;
  } catch (error) {
    const loadError = new Error(
      `Failed to load native @open-orpheus/network module: ${errorMessage(error)}`,
      { cause: error }
    );
    (loadError as NodeJS.ErrnoException).code = "ERR_NATIVE_LOAD";
    throw loadError;
  }
}

let cached: NativeNetworkBinding | undefined;

/** The process-wide native binding, loaded once on first use. */
export function getNativeNetwork(): NativeNetworkBinding {
  cached ??= loadNativeNetwork();
  return cached;
}

/**
 * Normalize a native rejection so callers can inspect `error.code`.
 *
 * The native side prefixes error messages with a stable `ERR_*` token; Node's
 * N-API error only carries that text in `message`, so lift it into `code`.
 */
export function normalizeNativeError(error: unknown): Error {
  if (error instanceof Error) {
    const match = /^(ERR_[A-Z0-9_]+):/.exec(error.message);
    if (match) (error as NodeJS.ErrnoException).code = match[1];
    return error;
  }
  return new Error(errorMessage(error));
}

/** The standard AbortError for a cancelled probe, carrying the signal's reason. */
export function abortError(signal?: AbortSignal): Error {
  const error = new Error("The operation was aborted", { cause: signal?.reason });
  error.name = "AbortError";
  return error;
}

/** Classify one interface from its native OS link type. */
export function nativeClassifyInterface(name: string): InterfaceKind {
  try {
    return getNativeNetwork().classifyInterface(name);
  } catch (error) {
    throw normalizeNativeError(error);
  }
}

/** Classify every OS interface from its native OS link type. */
export function nativeClassifyInterfaces(): Record<string, InterfaceKind> {
  try {
    return getNativeNetwork().classifyInterfaces();
  } catch (error) {
    throw normalizeNativeError(error);
  }
}

/**
 * Send one ICMP Echo through the native module.
 *
 * A pre-aborted signal rejects before the native call; the native Rust side
 * also observes the same signal while the probe waits.
 */
export async function nativePing(
  address: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<number | null> {
  if (signal?.aborted) throw abortError(signal);
  try {
    return await getNativeNetwork().ping(address, timeoutMs, signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw normalizeNativeError(error);
  }
}

/** Run a TTL-limited ICMP Echo trace through the native module. */
export async function nativeTraceroute(
  address: string,
  maxHops: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<NativeTracerouteHop[]> {
  if (signal?.aborted) throw abortError(signal);
  try {
    return await getNativeNetwork().traceroute(address, maxHops, timeoutMs, signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw normalizeNativeError(error);
  }
}
