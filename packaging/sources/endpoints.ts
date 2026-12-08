/**
 * Where packaging metadata is published, and where to look when a host is
 * unreachable.
 *
 * Mirrors are a resolution aid, not an output: generated metadata always names
 * the canonical host, because that is what Flathub and distro build machines
 * will fetch from. Reading a mirror here only keeps a blocked network from
 * making the manifest impossible to generate.
 *
 * `OO_PACKAGING_MIRRORS=off` disables them for a network that would rather see
 * the canonical failure than wait for fallbacks.
 */

import type { FetchTarget } from "./http.ts";

export interface Origin {
  /** Canonical base URL, never rewritten. */
  url: string;
  /** Byte-identical copies of the same tree on another host. */
  mirrors: readonly string[];
}

const CANONICAL = {
  node: { url: "https://nodejs.org/dist", mirrors: ["https://cdn.npmmirror.com/binaries/node"] },
  rust: {
    url: "https://static.rust-lang.org/dist",
    mirrors: ["https://mirrors.ustc.edu.cn/rust-static/dist"],
  },
  npm: { url: "https://registry.npmjs.org", mirrors: ["https://registry.npmmirror.com"] },
  /** Release assets live on a separate host; only `url` is ever usable. */
  github: { url: "https://github.com", mirrors: [] },
} satisfies Record<string, Origin>;

function mirrorsEnabled(): boolean {
  return process.env.OO_PACKAGING_MIRRORS !== "off";
}

/** Append a path to an origin, producing the canonical URL plus its mirrors. */
export function at(origin: Origin, path: string): FetchTarget {
  const mirrors = mirrorsEnabled()
    ? origin.mirrors.map((mirror) => `${mirror}${path}`)
    : ([] as string[]);
  return mirrors.length === 0
    ? { url: `${origin.url}${path}` }
    : { url: `${origin.url}${path}`, mirrors };
}

export const origins = CANONICAL;

/** The canonical URL only, for values that end up in a build recipe. */
export function canonical(origin: Origin, path: string): string {
  return `${origin.url}${path}`;
}
