import dns from "node:dns";
import type { Readable } from "node:stream";

import { abortError, nativePing, nativeTraceroute } from "./native";
import type { NativeTracerouteHop } from "./native";

/** DNS lookup result subset we rely on. */
export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupFunction = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<LookupAddress[]>;

export type SpeedStream = Readable;

/** A speed-test response: the body stream plus the HTTP status to validate. */
export interface SpeedDownload {
  stream: SpeedStream;
  status: number;
}

/** Native ICMP Echo. `null` means no reply before the timeout. */
export type PingProbe = (
  address: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<number | null>;

/** Native TTL-limited ICMP Echo trace. */
export type TracerouteProbe = (
  address: string,
  maxHops: number,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<NativeTracerouteHop[]>;

/** Component overrides so tests never spawn probes or open sockets. */
export interface ProbeRuntime {
  lookup?: LookupFunction;
  /** Overrides the native ICMP Echo probe. */
  ping?: PingProbe;
  /** Overrides the native traceroute probe. */
  traceroute?: TracerouteProbe;
  openStream?: (url: string, options: { signal: AbortSignal }) => Promise<SpeedDownload>;
  captiveProbe?: CaptivePortalProbe;
  now?: () => number;
  dnsTimeoutMs?: number;
  pingTimeoutMs?: number;
  /** Overall trace budget; split evenly over `TRACEROUTE_MAX_HOPS`. */
  tracerouteTimeoutMs?: number;
  speedTimeoutMs?: number;
  speedMaxBytes?: number;
  captiveTimeoutMs?: number;
}

/** A request that returns only the HTTP status, without following redirects. */
export type CaptivePortalProbe = (
  url: string,
  options: { signal: AbortSignal; timeoutMs: number }
) => Promise<{ status: number }>;

/** Expected to answer `204 No Content` when the network is not behind a portal. */
export const CAPTIVE_PORTAL_PROBE_URL = "http://connectivitycheck.gstatic.com/generate_204";
export const CAPTIVE_PORTAL_TIMEOUT_MS = 4_000;

export const DNS_TIMEOUT_MS = 3_000;
export const PING_TIMEOUT_MS = 2_000;
export const TRACEROUTE_TIMEOUT_MS = 8_000;
export const TRACEROUTE_MAX_HOPS = 8;
export const SPEED_TIMEOUT_MS = 10_000;
export const SPEED_MAX_BYTES = 10 * 1024 * 1024;

const defaultLookup: LookupFunction = (hostname, options) => dns.promises.lookup(hostname, options);

/** Settle `promise`, rejecting on timeout or abort, without leaking timers/listeners. */
function settleWithin<T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = (callback: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => finish(() => reject(abortError(signal)));
    const timer = setTimeout(() => finish(() => reject(new Error("probe timeout"))), timeoutMs);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Resolve all addresses for a host, preserving resolver order and deduplicating. */
export async function resolveDomain(
  hostname: string,
  signal: AbortSignal,
  runtime: ProbeRuntime = {}
): Promise<string[]> {
  const lookup = runtime.lookup ?? defaultLookup;
  const timeoutMs = runtime.dnsTimeoutMs ?? DNS_TIMEOUT_MS;
  const records = await settleWithin(
    lookup(hostname, { all: true, verbatim: true }),
    timeoutMs,
    signal
  );
  return dedupe(records.map((record) => record.address));
}

export function qualityForRtt(rttMs: number): string {
  if (rttMs <= 100) return "良好";
  if (rttMs <= 250) return "一般";
  return "较差";
}

/** Format a ping result the way the native client displays it. */
export function formatPingResult(address: string, rttMs: number | null): string {
  if (rttMs === null) return `${address}|超时|100%|0ms`;
  return `${address}|${qualityForRtt(rttMs)}|0%|${Math.round(rttMs)}ms`;
}

/**
 * Ping an address once through the native module. Returns the formatted
 * diagnostic result, including the explicit timeout form. Native failures
 * (missing addon, denied capability, invalid address) propagate unchanged.
 */
export async function pingAddress(
  address: string,
  signal: AbortSignal,
  runtime: ProbeRuntime = {}
): Promise<string> {
  if (signal.aborted) throw abortError(signal);
  const timeoutMs = runtime.pingTimeoutMs ?? PING_TIMEOUT_MS;
  const ping = runtime.ping ?? nativePing;
  const rttMs = await ping(address, timeoutMs, signal);
  return formatPingResult(address, rttMs);
}

function formatHopRtt(rttMs: number | null | undefined): string {
  if (rttMs === undefined || rttMs === null) return "";
  return rttMs < 1 ? "<1 ms" : `${Math.round(rttMs)} ms`;
}

/** Format one traced hop as the numbered line the diagnostic displays. */
export function formatTracerouteHop(hop: NativeTracerouteHop): string {
  const ttl = String(hop.ttl).padStart(3, " ");
  if (hop.timedOut || !hop.router) return `${ttl}    *`;
  const rtt = formatHopRtt(hop.rttMs);
  return rtt ? `${ttl}    ${rtt} ${hop.router}` : `${ttl}    ${hop.router}`;
}

/**
 * Run one native ICMP traceroute. Native failures propagate unchanged; there
 * is no CLI, UDP, or raw-socket fallback.
 */
export async function tracerouteAddress(
  address: string,
  signal: AbortSignal,
  runtime: ProbeRuntime = {}
): Promise<string[]> {
  if (signal.aborted) throw abortError(signal);
  const timeoutMs = runtime.tracerouteTimeoutMs ?? TRACEROUTE_TIMEOUT_MS;
  const perHopTimeoutMs = Math.max(1, Math.floor(timeoutMs / TRACEROUTE_MAX_HOPS));
  const traceroute = runtime.traceroute ?? nativeTraceroute;
  const hops = await traceroute(address, TRACEROUTE_MAX_HOPS, perHopTimeoutMs, signal);
  return hops.map(formatTracerouteHop);
}

/**
 * Detect a captive portal (a network that requires login) by probing an
 * endpoint that answers `204 No Content` when the network is open. A portal
 * intercepts the request and redirects to a login page or returns anything
 * other than 204; timeouts and other failures are treated as not restricted
 * (a network problem, not an authentication wall).
 */
export async function detectRestricted(
  signal: AbortSignal,
  runtime: ProbeRuntime = {}
): Promise<boolean> {
  if (signal.aborted) return false;
  const probe = runtime.captiveProbe;
  if (!probe) return false;
  const timeoutMs = runtime.captiveTimeoutMs ?? CAPTIVE_PORTAL_TIMEOUT_MS;
  try {
    const { status } = await settleWithin(
      probe(CAPTIVE_PORTAL_PROBE_URL, { signal, timeoutMs }),
      timeoutMs,
      signal
    );
    return status !== 204;
  } catch (error) {
    if (signal.aborted) return false;
    LOGGER.debug({ err: error }, "Network diagnostic captive portal probe failed");
    return false;
  }
}

export function isValidSpeedUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Download a small speed-test object and report average bytes/second, bounded
 * by both a byte cap and a wall-clock timeout. Any failure reports zero.
 */
export async function measureDownload(
  url: string,
  signal: AbortSignal,
  runtime: ProbeRuntime
): Promise<{ bytesPerSecond: number }> {
  if (signal.aborted || !isValidSpeedUrl(url)) return { bytesPerSecond: 0 };
  const openStream = runtime.openStream;
  if (!openStream) return { bytesPerSecond: 0 };
  const now = runtime.now ?? Date.now;
  const timeoutMs = runtime.speedTimeoutMs ?? SPEED_TIMEOUT_MS;
  const maxBytes = runtime.speedMaxBytes ?? SPEED_MAX_BYTES;

  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  signal.addEventListener("abort", onExternalAbort, { once: true });

  return new Promise((resolve) => {
    let settled = false;
    let bytes = 0;
    const startedAt = now();
    let stream: SpeedStream | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      controller.signal.removeEventListener("abort", onStreamAbort);
      signal.removeEventListener("abort", onExternalAbort);
      controller.abort();
      try {
        stream?.destroy();
      } catch {
        // The stream may already be closed.
      }
      const seconds = (now() - startedAt) / 1000;
      resolve({ bytesPerSecond: seconds > 0 ? Math.round(bytes / seconds) : 0 });
    };
    const onStreamAbort = (): void => finish();

    controller.signal.addEventListener("abort", onStreamAbort, { once: true });
    timer = setTimeout(finish, timeoutMs);

    void openStream(url, { signal: controller.signal }).then(
      ({ stream: opened, status }) => {
        if (settled) {
          try {
            opened.destroy();
          } catch {
            // Ignore teardown errors after timeout/abort.
          }
          return;
        }
        // An error page (expired speed-test URL, 403/404/500) has a body too;
        // never count its bytes as download throughput.
        if (status < 200 || status >= 300) {
          opened.on("error", () => undefined);
          try {
            opened.destroy();
          } catch {
            // The stream may already be closed.
          }
          finish();
          return;
        }
        stream = opened;
        stream.on("data", (chunk: Buffer | string) => {
          bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
          if (bytes >= maxBytes) finish();
        });
        stream.on("end", finish);
        stream.on("close", finish);
        stream.on("error", finish);
      },
      () => finish()
    );
  });
}
