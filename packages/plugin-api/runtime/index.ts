// Runtime client for plugin scripts. Bundled by plugins; no host imports.
//
// The surface is installed by the plugin's preload realm when it publishes an
// API with `runtime.mainWorld.mount(...)`.

export interface BridgeSerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly data?: unknown;
}

export type BridgeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: BridgeSerializedError };

/** The subset of `window.__ooBridge` a plugin client needs. */
export interface BridgeSurface {
  request(route: string, args: unknown[]): Promise<BridgeResult>;
}

/** The API a plugin published, as seen from the renderer. */
export type BridgeEndpoint<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : T[K] extends object
      ? BridgeEndpoint<T[K]>
      : T[K];
};

export class BridgeRequestError extends Error {
  readonly code?: string;
  readonly data?: unknown;

  constructor(error: BridgeSerializedError) {
    super(error.message);
    this.name = error.name || "BridgeRequestError";
    this.code = error.code;
    this.data = error.data;
  }
}

export interface BridgeClient {
  connect<T>(route: string): BridgeEndpoint<T>;
}

export function createClient(surface: BridgeSurface): BridgeClient {
  return {
    connect<T>(route: string): BridgeEndpoint<T> {
      return endpoint(surface, route) as BridgeEndpoint<T>;
    },
  };
}

/**
 * Connect to a route on the current window's surface.
 *
 * The plugin must have mounted an API from its preload realm first; that mount
 * is what creates and exposes `window.__ooBridge`.
 */
export function connect<T>(route: string, surface?: BridgeSurface): BridgeEndpoint<T> {
  return createClient(surface ?? windowSurface()).connect<T>(route);
}

function windowSurface(): BridgeSurface {
  const surface = (globalThis as { __ooBridge?: BridgeSurface }).__ooBridge;
  if (!surface) {
    throw new Error(
      "No __ooBridge surface is exposed in this window; the plugin's preload realm has not mounted an API."
    );
  }
  return surface;
}

function endpoint(surface: BridgeSurface, route: string, path: string[] = []): unknown {
  return new Proxy(function bridgeMethod() {}, {
    get(_target, property) {
      if (typeof property === "symbol" || property === "then") return undefined;
      return endpoint(surface, route, [...path, property]);
    },
    async apply(_target, _thisArg, args: unknown[]) {
      const result = await surface.request([route, ...path].join("."), args);
      if (!result.ok) throw new BridgeRequestError(result.error);
      return result.value;
    },
  });
}
