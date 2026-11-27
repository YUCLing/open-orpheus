/**
 * Typed client surface over a mount.
 *
 * Property access builds a route; calling a leaf sends a request, and leaves
 * under `events` create subscriptions. The proxy is path-based, so nested
 * contract groups work without codegen.
 */

import type { BridgeError } from "./protocol";

type AnyFunction = (...args: any[]) => any;

export type EventArgs<F> = F extends (callback: (...args: infer A) => void) => unknown ? A : never;

export type EventEndpoint<E> = {
  [K in keyof E]: E[K] extends (callback: (payload: any) => void) => unknown
    ? (
        callback: (...args: EventArgs<E[K]>) => void,
        onError?: (error: BridgeError) => void
      ) => () => void
    : E[K] extends object
      ? EventEndpoint<E[K]>
      : never;
};

export type Endpoint<T> = {
  [
    K in keyof T as K extends "events"
      ? never
      : T[K] extends AnyFunction
        ? K
        : T[K] extends object
          ? K
          : never
  ]: T[K] extends AnyFunction
    ? (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>>
    : T[K] extends object
      ? Endpoint<T[K]>
      : never;
} & (T extends { events: infer E } ? { events: EventEndpoint<E> } : {});

export interface EndpointHooks {
  /** Send a request for the route suffix (for example `cache.getStats`). */
  request(route: string, args: unknown[]): Promise<unknown>;
  /** Subscribe to an event route suffix (for example `timeUpdate`). */
  subscribe(
    route: string,
    callback: (...args: unknown[]) => void,
    onError?: (error: BridgeError) => void
  ): () => void;
}

export function createEndpoint<T>(hooks: EndpointHooks): Endpoint<T> {
  const node = (path: string[]): unknown =>
    new Proxy(function endpointNode() {}, {
      get(_target, property) {
        if (typeof property === "symbol" || property === "then") return undefined;
        return node([...path, property]);
      },
      apply(_target, _thisArg, args: unknown[]) {
        if (path[0] === "events") {
          const suffix = path.slice(1).join(".");
          const callback = args[0] as (...payload: unknown[]) => void;
          return hooks.subscribe(
            suffix,
            (...payload) => callback(...payload),
            args[1] as ((error: BridgeError) => void) | undefined
          );
        }
        return hooks.request(path.join("."), args);
      },
    });

  return node([]) as Endpoint<T>;
}

const joinRoute = (mount: string, suffix: string): string =>
  suffix ? `${mount}.${suffix}` : mount;

export { joinRoute };
