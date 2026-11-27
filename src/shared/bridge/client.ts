/**
 * Renderer-main-world client for the bridge surface exposed by
 * `MainWorldBridge` (usually `window.__ooBridge`).
 *
 * The surface speaks frames-ish envelopes; this module turns it into the same
 * typed `Endpoint` proxies the rest of the bridge uses.
 */

import { createEndpoint, joinRoute, type Endpoint } from "./endpoint";
import { BridgeError, type Result } from "./protocol";

export interface BridgeSurface {
  request(route: string, args: unknown[]): Promise<Result>;
  subscribe(route: string, callback: (...args: unknown[]) => void): number;
  unsubscribe(id: number): void;
}

export interface BridgeClient {
  readonly surface: BridgeSurface;
  connect<T>(route: string): Endpoint<T>;
}

export function createClient(surface: BridgeSurface): BridgeClient {
  return {
    surface,
    connect<T>(route: string): Endpoint<T> {
      return createEndpoint<T>({
        request: (suffix, args) => {
          const fullRoute = joinRoute(route, suffix);
          return surface.request(fullRoute, args).then((result) => {
            if (result.ok) return result.value;
            throw BridgeError.from(result.error);
          });
        },
        subscribe: (suffix, callback) => {
          const id = surface.subscribe(joinRoute(route, suffix), callback);
          return () => surface.unsubscribe(id);
        },
      });
    },
  };
}

/** Build a client over the bridge surface exposed on the global object. */
export function windowClient(key = "__ooBridge"): BridgeClient {
  const surface = (globalThis as unknown as Record<string, unknown>)[key] as
    | BridgeSurface
    | undefined;
  if (!surface) {
    throw new BridgeError("BridgeNotExposed", `window.${key} is not exposed by the preload`);
  }
  return createClient(surface);
}
