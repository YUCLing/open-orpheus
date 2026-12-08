/**
 * HTTP access for packaging metadata.
 *
 * These are small, idempotent reads, so a failure is retried and — when the
 * canonical host stays unreachable — retried against a mirror. Mirrors are
 * never written into generated metadata: the URL that ends up in a manifest is
 * always the canonical one, so a workaround for one machine's network cannot
 * leak into a published build.
 *
 * `fetch` reports every transport failure as the same bare `TypeError: fetch
 * failed`, with the actual reason (DNS, refused connection, TLS, timeout) on
 * `cause`. Errors raised here therefore name the location and the reason, which
 * is the difference between "try again later" and "this host is blocked".
 */

import { describeError, rootCause } from "../core/errors.ts";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 500;
/** Some mirrors answer differently — or not at all — for an anonymous agent. */
const USER_AGENT = "open-orpheus-packaging/1.0";

export interface FetchTarget {
  /** Canonical location: the URL recorded in generated packaging metadata. */
  url: string;
  /** Byte-identical copies on other hosts, tried only after `url` fails. */
  mirrors?: readonly string[];
}

export interface FetchOptions {
  /** What is being fetched, e.g. "node checksums", for error messages. */
  what: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  attempts?: number;
  /** Extra guidance appended when every location failed. */
  hint?: string;
}

/** A request that already carries a complete, human-readable explanation. */
class FetchError extends Error {}

interface Attempt {
  location: string;
  error: unknown;
}

/**
 * One error listing where each location failed.
 *
 * The first line keeps the usual `cannot fetch X` shape but ends with the
 * deepest cause, not undici's contentless `fetch failed`; the per-location
 * lines keep the full chain for when the detail matters.
 */
function failure(options: FetchOptions, target: FetchTarget, attempts: Attempt[]): string {
  const first = attempts[0];
  const headline = first === undefined ? "unknown error" : rootCause(first.error);
  const lines = [`cannot fetch ${options.what} (${target.url}): ${headline}`];
  for (const item of attempts.slice(1)) {
    lines.push(`  ${item.location}: ${describeError(item.error)}`);
  }
  if (options.hint !== undefined) lines.push(`  hint: ${options.hint}`);
  return lines.join("\n");
}

function location(url: string, index: number): string {
  return index === 0 ? url : `mirror ${url}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function request<T>(
  target: FetchTarget,
  options: FetchOptions,
  read: (response: Response) => Promise<T>
): Promise<T> {
  const urls = [target.url, ...(target.mirrors ?? [])];
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const failures: Attempt[] = [];

  for (const [index, url] of urls.entries()) {
    const where = location(url, index);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetch(url, {
          headers: { "User-Agent": USER_AGENT, ...options.headers },
          signal: AbortSignal.timeout(timeoutMs),
        });
        // The body is read inside the attempt: a connection that dies after the
        // headers must be retried (and mirrored) like any other failure.
        if (response.ok) return await read(response);
        const status = `HTTP ${response.status} ${response.statusText}`.trim();
        // A 4xx (other than rate limiting) means the request itself is wrong —
        // a bad version pin, a moved file — and neither a retry nor a mirror
        // will change that answer.
        if (response.status !== 429 && response.status < 500) {
          throw new FetchError(
            failure(options, target, [{ location: where, error: new Error(status) }])
          );
        }
        // Release the connection before retrying; the body is of no interest.
        await response.body?.cancel().catch(() => undefined);
        failures.push({ location: where, error: new Error(status) });
      } catch (error) {
        if (error instanceof FetchError) throw error;
        failures.push({ location: where, error });
      }
      if (attempt < attempts) await delay(RETRY_DELAY_MS * attempt);
    }
  }

  throw new FetchError(failure(options, target, collapse(failures, urls.length)));
}

/**
 * Keep the most recent failure per location, so a retried attempt does not
 * repeat the same line.
 */
function collapse(failures: Attempt[], locations: number): Attempt[] {
  if (locations === 1) return failures.slice(-1);
  const byLocation = new Map<string, unknown>();
  for (const item of failures) byLocation.set(item.location, item.error);
  return [...byLocation].map(([location, error]) => ({ location, error }));
}

export async function fetchText(
  target: FetchTarget | string,
  options: FetchOptions
): Promise<string> {
  const resolved = typeof target === "string" ? { url: target } : target;
  return request(resolved, options, (response) => response.text());
}

export async function fetchJson<T>(
  target: FetchTarget | string,
  options: FetchOptions
): Promise<T> {
  const resolved = typeof target === "string" ? { url: target } : target;
  const body = await request(resolved, options, (response) => response.text());
  try {
    return JSON.parse(body) as T;
  } catch {
    // Mirrors and captive portals answer with HTML; saying so is far more
    // useful than an "Unexpected token <" that names no host.
    throw new Error(
      `cannot parse ${options.what} from ${resolved.url}: expected JSON, got ${body.length} bytes starting ${JSON.stringify(body.slice(0, 40))}`
    );
  }
}

export async function fetchBytes(
  target: FetchTarget | string,
  options: FetchOptions
): Promise<Buffer> {
  const resolved = typeof target === "string" ? { url: target } : target;
  return request(resolved, options, async (response) => Buffer.from(await response.arrayBuffer()));
}
