/**
 * Hub: the per-realm router.
 *
 * A hub owns three things:
 *   - mounts: routes served by this realm,
 *   - ports: bridges attached to this realm (one per outside peer),
 *   - links: explicit relay rules between two attached ports.
 *
 * Routes are resolved locally first, then through a link, and rejected
 * otherwise. All frames are correlated with ids owned by the sending hop; a
 * link rewrites ids on the way through and remembers how to send the response
 * back.
 */

import { createEndpoint, joinRoute, type Endpoint, type EventArgs } from "./endpoint";
import {
  BridgeError,
  serializeError,
  type Frame,
  type RequestFrame,
  type ResponseFrame,
  type SerializedError,
  type SubscribeFrame,
  type SubscribeResultFrame,
} from "./protocol";
import { RouteTable } from "./routes";

type AnyFunction = (...args: any[]) => unknown;

export interface BridgeInfo<Meta = unknown> {
  /** Stable id of this port, unique within the hub. */
  readonly id: string;
  /**
   * Opaque transport metadata (realm, window, session, ...). The hub never
   * interprets it; it is forwarded to `authorize` and diagnostics verbatim.
   */
  readonly meta: Meta;
}

/** A transport across one boundary. Inert until attached to a hub. */
export interface Bridge<Meta = unknown> {
  readonly info: BridgeInfo<Meta>;
  send(frame: Frame): void;
  onFrame(handler: (frame: Frame) => void): () => void;
  close(): void;
}

export interface Origin<Meta = unknown> {
  readonly bridgeId: string;
  /** Port ids the frame traversed, oldest first. */
  readonly chain: readonly string[];
  /** The peer metadata supplied by the transport that opened this port. */
  readonly meta: Meta;
}

export interface CallContext<Meta = unknown> {
  readonly route: string;
  readonly origin: Origin<Meta>;
  readonly signal: AbortSignal;
  /** Id of the port the call arrived on. */
  readonly peer: string;
}

export type Handler<Meta = unknown> = (ctx: CallContext<Meta>, ...args: unknown[]) => unknown;

export type Handlers<T, Meta = unknown> = {
  [
    K in keyof T as K extends "events"
      ? never
      : T[K] extends AnyFunction
        ? K
        : T[K] extends object
          ? K
          : never
  ]: T[K] extends AnyFunction
    ? (ctx: CallContext<Meta>, ...args: Parameters<T[K]>) => ReturnType<T[K]>
    : T[K] extends object
      ? Handlers<T[K], Meta>
      : never;
};

export type Emitter<T> = {
  [K in keyof T]: T[K] extends (callback: (...args: any) => void) => unknown
    ? (...args: EventArgs<T[K]>) => void
    : T[K] extends object
      ? Emitter<T[K]>
      : never;
};

export interface Mount<T> {
  readonly route: string;
  readonly emit: T extends { events: infer E } ? Emitter<E> : Record<string, never>;
  dispose(): void;
}

export interface MountOptions<Meta = unknown> {
  /** Fine-grained origin check, applied after the port ingress ACL. */
  readonly authorize?: (origin: Origin<Meta>) => boolean;
}

export interface LinkOptions {
  /** Consumer route pattern → server route pattern. Also the link's ACL. */
  readonly routes: Readonly<Record<string, string>>;
  /** Default timeout for requests traversing this link. */
  readonly timeoutMs?: number;
}

export interface ConnectOptions {
  readonly timeoutMs?: number;
  readonly onError?: (error: BridgeError) => void;
}

export interface Port<Meta = unknown> {
  readonly id: string;
  readonly origin: Origin<Meta>;
  send(frame: Frame): void;
  dispose(): void;
}

export interface Link {
  dispose(): void;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

interface Subscription {
  readonly route: string;
  readonly callback: (...args: unknown[]) => void;
  readonly onError?: (error: BridgeError) => void;
}

interface PortRecord<Meta = unknown> {
  readonly id: string;
  readonly bridge: Bridge<Meta>;
  readonly origin: Origin<Meta>;
  readonly pending: Map<number, PendingCall>;
  /** Subscriptions this hub created on the peer; events resolve through these. */
  readonly outboundSubscriptions: Map<number, Subscription>;
  /** Subscriptions peers created here; emitted events are delivered through these. */
  readonly inboundSubscriptions: Map<number, Subscription>;
  readonly inflight: Map<number, AbortController>;
  nextId: number;
  /** Preload document identity carried by IPC frames. */
  session?: string;
  /** Sessions already observed; late frames from an old document are dropped. */
  readonly seenSessions: Set<string>;
  /** Incremented when the document changes; stale async responses are dropped. */
  generation: number;
  closed: boolean;
  off: () => void;
}

interface MountRecord<Meta = unknown> {
  readonly route: string;
  readonly handlers: Map<string, Handler<Meta>>;
  readonly authorize: (origin: Origin<Meta>) => boolean;
}

interface LinkEntry {
  readonly clientId: number;
  readonly serverId: number;
  readonly routeFrom: string;
  readonly routeTo: string;
  readonly kind: "req" | "sub";
  timer?: ReturnType<typeof setTimeout>;
}

interface LinkRecord<Meta = unknown> {
  readonly client: PortRecord<Meta>;
  readonly server: PortRecord<Meta>;
  readonly table: RouteTable;
  readonly timeoutMs?: number;
  readonly toServer: Map<number, number>;
  readonly toClient: Map<number, number>;
  readonly entries: Map<number, LinkEntry>;
}

interface LocalSubscription {
  readonly route: string;
  readonly callback: (...args: unknown[]) => void;
}

function collectHandlers(value: unknown, path: string[], out: Map<string, Handler>): void {
  if (typeof value === "function") {
    out.set(path.join("."), value as Handler);
    return;
  }
  if (value === null || typeof value !== "object") return;

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    // `events` describes push direction; it has no handlers to register.
    if (path.length === 0 && key === "events") continue;
    collectHandlers(child, [...path, key], out);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isSerializedError(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.message === "string" &&
    (value.code === undefined || typeof value.code === "string")
  );
}

function isFrameEnvelope(
  value: unknown
): value is Record<string, unknown> & { t: string; id: number } {
  return (
    isRecord(value) &&
    typeof value.t === "string" &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id)
  );
}

function validateFrame(value: unknown): Frame | null {
  if (!isFrameEnvelope(value)) return null;
  if (value.session !== undefined && typeof value.session !== "string") return null;

  switch (value.t) {
    case "req":
      return typeof value.route === "string" &&
        Array.isArray(value.args) &&
        isStringArray(value.chain)
        ? (value as unknown as Frame)
        : null;
    case "sub":
      return typeof value.route === "string" && isStringArray(value.chain)
        ? (value as unknown as Frame)
        : null;
    case "res":
      return typeof value.ok === "boolean" && (value.ok || isSerializedError(value.error))
        ? (value as unknown as Frame)
        : null;
    case "sres":
      return typeof value.ok === "boolean" && (value.ok || isSerializedError(value.error))
        ? (value as unknown as Frame)
        : null;
    case "evt":
      return Array.isArray(value.payload) ? (value as unknown as Frame) : null;
    case "unsub":
    case "cancel":
      return value as unknown as Frame;
    default:
      return null;
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class HubImpl<Meta = unknown> {
  private readonly mounts = new Map<string, MountRecord<Meta>>();
  private readonly ports = new Map<string, PortRecord<Meta>>();
  private readonly portRecords = new WeakMap<Port<Meta>, PortRecord<Meta>>();
  private readonly links: LinkRecord<Meta>[] = [];
  private readonly localSubs = new Map<number, LocalSubscription>();
  private readonly localOrigin: Origin<Meta>;
  private localSubSeq = 0;
  private closed = false;

  constructor(options: { localMeta?: Meta } = {}) {
    this.localOrigin = {
      bridgeId: "local",
      chain: [],
      // Local calls have no peer transport; callers that care about the
      // metadata should supply one when creating the hub.
      meta: options.localMeta as Meta,
    };
  }

  // #region mounts

  mount<T>(route: string, impl: Handlers<T, Meta>, options: MountOptions<Meta> = {}): Mount<T> {
    this.assertOpen();
    if (!route || route.includes("*")) {
      throw new BridgeError("InvalidMount", `Invalid mount route "${route}"`);
    }
    if (this.mounts.has(route)) {
      throw new BridgeError("MountConflict", `Route "${route}" is already mounted`);
    }

    const handlers = new Map<string, Handler>();
    collectHandlers(impl, [], handlers);

    const record: MountRecord<Meta> = {
      route,
      handlers,
      authorize: options.authorize ?? (() => true),
    };
    this.mounts.set(route, record);

    return {
      route,
      emit: this.createEmitter(route) as Mount<T>["emit"],
      dispose: () => {
        // A stale handle from a replaced mount must not clean up the new one.
        if (this.mounts.get(route) !== record) return;
        this.mounts.delete(route);
        this.dropSubscriptions(route);
      },
    };
  }

  // #endregion

  // #region ports

  attach(bridge: Bridge<Meta>): Port<Meta> {
    this.assertOpen();
    if (this.ports.has(bridge.info.id)) {
      throw new BridgeError(
        "BridgeAlreadyAttached",
        `Bridge "${bridge.info.id}" is already attached to this hub`
      );
    }

    const record: PortRecord<Meta> = {
      id: bridge.info.id,
      bridge,
      origin: {
        bridgeId: bridge.info.id,
        chain: [],
        meta: bridge.info.meta,
      },
      pending: new Map(),
      outboundSubscriptions: new Map(),
      inboundSubscriptions: new Map(),
      inflight: new Map(),
      nextId: 0,
      seenSessions: new Set(),
      generation: 0,
      closed: false,
      off: () => {},
    };

    record.off = bridge.onFrame((frame) => this.dispatch(record, frame));
    this.ports.set(record.id, record);

    const port: Port<Meta> = {
      id: record.id,
      origin: record.origin,
      send: (frame) => this.send(record, frame),
      dispose: () => this.detach(record),
    };
    this.portRecords.set(port, record);
    return port;
  }

  // #endregion

  // #region relay

  bridge(client: Port<Meta>, server: Port<Meta>, options: LinkOptions): Link {
    this.assertOpen();
    const clientRecord = this.requirePort(client);
    const serverRecord = this.requirePort(server);

    if (clientRecord === serverRecord) {
      throw new BridgeError("InvalidLink", "A link needs two distinct ports");
    }

    const link: LinkRecord<Meta> = {
      client: clientRecord,
      server: serverRecord,
      table: RouteTable.from(options.routes),
      timeoutMs: options.timeoutMs,
      toServer: new Map(),
      toClient: new Map(),
      entries: new Map(),
    };
    this.links.push(link);

    return { dispose: () => this.removeLink(link) };
  }

  // #endregion

  // #region consumers

  connect<T>(route: string, options?: ConnectOptions): Endpoint<T>;
  connect<T>(port: Port<Meta>, route: string, options?: ConnectOptions): Endpoint<T>;
  connect<T>(
    first: string | Port<Meta>,
    second?: string | ConnectOptions,
    third?: ConnectOptions
  ): Endpoint<T> {
    this.assertOpen();

    const local = typeof first === "string";
    const route = (local ? first : second) as string;
    const options = (local ? second : third) as ConnectOptions | undefined;
    const record = local ? null : this.requirePort(first as Port<Meta>);

    if (!route) throw new BridgeError("InvalidMount", "A bridge route is required");

    return createEndpoint<T>({
      request: (suffix, args) => {
        const fullRoute = joinRoute(route, suffix);
        return record
          ? this.requestVia(record, fullRoute, args, options)
          : this.requestLocal(fullRoute, args);
      },
      subscribe: (suffix, callback, onError) => {
        const fullRoute = joinRoute(route, suffix);
        return record
          ? this.subscribeVia(record, fullRoute, callback, onError ?? options?.onError)
          : this.subscribeLocal(fullRoute, callback, onError ?? options?.onError);
      },
    });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const record of this.ports.values()) this.detach(record);
    this.mounts.clear();
    this.localSubs.clear();
    this.links.length = 0;
  }

  // #endregion

  // #region dispatch

  private dispatch(record: PortRecord<Meta>, incoming: Frame): void {
    if (this.closed) return;

    const frame = validateFrame(incoming);
    if (!frame) {
      if (isFrameEnvelope(incoming)) {
        if (incoming.t === "req") {
          this.fail(record, incoming.id, "InvalidFrame", "Malformed bridge request");
        } else if (incoming.t === "sub") {
          this.failSub(record, incoming.id, "InvalidFrame", "Malformed bridge subscription");
        }
      }
      LOGGER.warn({ bridge: record.id }, "Bridge dropped a malformed frame");
      return;
    }

    if (!this.acceptSession(record, frame)) return;

    try {
      switch (frame.t) {
        case "req":
          void this.handleRequest(record, frame).catch((error: unknown) => {
            this.reportDispatchFailure(record, frame, error);
          });
          return;
        case "sub":
          this.handleSubscribe(record, frame);
          return;
        case "res":
        case "sres":
          this.handleResponse(record, frame);
          return;
        case "evt":
          this.handleEvent(record, frame);
          return;
        case "unsub":
          this.handleUnsubscribe(record, frame);
          return;
        case "cancel":
          this.handleCancel(record, frame);
          return;
        default:
          return;
      }
    } catch (error) {
      this.reportDispatchFailure(record, frame, error);
    }
  }

  private reportDispatchFailure(record: PortRecord<Meta>, frame: Frame, error: unknown): void {
    LOGGER.error({ err: serializeError(error), frame: frame.t }, "Bridge frame dispatch failed");
    if (record.closed) return;
    if (frame.t === "req") {
      this.fail(record, frame.id, "InternalError", toErrorMessage(error));
    } else if (frame.t === "sub") {
      this.failSub(record, frame.id, "InternalError", toErrorMessage(error));
    }
  }

  private acceptSession(record: PortRecord<Meta>, frame: Frame): boolean {
    const session = frame.session;
    if (session === undefined) return true;
    if (record.session === session) return true;
    if (record.session === undefined) {
      record.session = session;
      record.seenSessions.add(session);
      return true;
    }
    if (record.seenSessions.has(session)) return false;
    record.seenSessions.add(session);
    this.resetPortSession(record, session);
    return true;
  }

  private resetPortSession(record: PortRecord<Meta>, session: string): void {
    for (const controller of record.inflight.values()) controller.abort();
    record.inflight.clear();

    for (const pending of record.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new BridgeError("BridgeClosed", "The renderer document changed"));
    }
    record.pending.clear();

    record.inboundSubscriptions.clear();
    record.outboundSubscriptions.clear();

    for (let index = this.links.length - 1; index >= 0; index -= 1) {
      const link = this.links[index];
      if (link.client === record || link.server === record) this.removeLink(link);
    }

    record.nextId = 0;
    record.generation += 1;
    record.session = session;
  }

  private async handleRequest(record: PortRecord<Meta>, frame: RequestFrame): Promise<void> {
    if (frame.chain.includes(record.id)) {
      this.fail(record, frame.id, "BridgeLoop", `Bridge loop detected at "${record.id}"`);
      return;
    }

    const target = this.resolveMount(frame.route);
    if (target) {
      const origin = this.originFor(record, frame.chain);
      if (!target.mount.authorize(origin)) {
        this.fail(
          record,
          frame.id,
          "Unauthorized",
          `Mount "${target.mount.route}" rejected the call`
        );
        return;
      }

      const handler = target.mount.handlers.get(target.relative);
      if (!handler) {
        this.fail(record, frame.id, "NoHandler", `No handler for "${frame.route}"`);
        return;
      }

      const generation = record.generation;
      const controller = new AbortController();
      record.inflight.set(frame.id, controller);
      try {
        const value = await handler(
          { route: frame.route, origin, signal: controller.signal, peer: record.id },
          ...frame.args
        );
        if (record.generation === generation) {
          this.send(record, { t: "res", id: frame.id, ok: true, value });
        }
      } catch (error) {
        if (record.generation === generation) {
          this.send(record, { t: "res", id: frame.id, ok: false, error: serializeError(error) });
        }
      } finally {
        if (record.inflight.get(frame.id) === controller) record.inflight.delete(frame.id);
      }
      return;
    }

    const matches = this.matchingLinks(record, frame.route);
    if (matches.length === 0) {
      this.fail(record, frame.id, "NoRoute", `No route for "${frame.route}" at "${record.id}"`);
      return;
    }
    if (matches.length > 1) {
      this.fail(
        record,
        frame.id,
        "AmbiguousRoute",
        `Route "${frame.route}" matches ${matches.length} links`
      );
      return;
    }
    this.forward(record, matches[0], frame);
  }

  private handleSubscribe(record: PortRecord<Meta>, frame: SubscribeFrame): void {
    if (frame.chain.includes(record.id)) {
      this.failSub(record, frame.id, "BridgeLoop", `Bridge loop detected at "${record.id}"`);
      return;
    }

    const target = this.resolveMount(frame.route);
    if (target) {
      if (!target.mount.authorize(this.originFor(record, frame.chain))) {
        this.failSub(
          record,
          frame.id,
          "Unauthorized",
          `Mount "${target.mount.route}" rejected the subscription`
        );
        return;
      }
      record.inboundSubscriptions.set(frame.id, { route: frame.route, callback: () => {} });
      this.send(record, { t: "sres", id: frame.id, ok: true });
      return;
    }

    const matches = this.matchingLinks(record, frame.route);
    if (matches.length === 0) {
      this.failSub(record, frame.id, "NoRoute", `No route for "${frame.route}" at "${record.id}"`);
      return;
    }
    if (matches.length > 1) {
      this.failSub(
        record,
        frame.id,
        "AmbiguousRoute",
        `Route "${frame.route}" matches ${matches.length} links`
      );
      return;
    }
    this.forward(record, matches[0], frame);
  }

  private handleResponse(
    record: PortRecord<Meta>,
    frame: ResponseFrame | SubscribeResultFrame
  ): void {
    const link = this.links.find(
      (candidate) => candidate.server === record && candidate.toClient.has(frame.id)
    );
    if (link) {
      const clientId = link.toClient.get(frame.id) as number;
      // A successful subscription ack keeps the link entry alive for the
      // events that follow; a response, or a failed subscription, ends it.
      if (frame.t === "res" || !frame.ok) this.forget(link, frame.id);
      this.send(link.client, { ...frame, id: clientId });
      return;
    }

    const pending = record.pending.get(frame.id);
    if (frame.t === "sres") {
      if (frame.ok) return; // ack for a subscription created through this port
      const subscription = record.outboundSubscriptions.get(frame.id);
      record.outboundSubscriptions.delete(frame.id);
      const error = BridgeError.from(frame.error);
      if (subscription?.onError) subscription.onError(error);
      else LOGGER.warn({ bridge: record.id, err: error }, "Bridge subscription failed");
      return;
    }

    if (!pending) {
      LOGGER.warn({ bridge: record.id, id: frame.id }, "Bridge dropped an orphaned response");
      return;
    }
    record.pending.delete(frame.id);
    if (pending.timer) clearTimeout(pending.timer);

    if (frame.ok) pending.resolve(frame.value);
    else pending.reject(BridgeError.from(frame.error));
  }

  private handleEvent(record: PortRecord<Meta>, frame: Extract<Frame, { t: "evt" }>): void {
    const link = this.links.find(
      (candidate) => candidate.server === record && candidate.toClient.has(frame.id)
    );
    if (link) {
      const clientId = link.toClient.get(frame.id) as number;
      this.send(link.client, { ...frame, id: clientId });
      return;
    }

    const subscription = record.outboundSubscriptions.get(frame.id);
    if (!subscription) return;
    try {
      subscription.callback(...frame.payload);
    } catch (error) {
      LOGGER.warn(
        { err: serializeError(error), bridge: record.id },
        "Bridge event subscriber threw"
      );
    }
  }

  private handleUnsubscribe(record: PortRecord<Meta>, frame: Extract<Frame, { t: "unsub" }>): void {
    const link = this.links.find(
      (candidate) => candidate.client === record && candidate.toServer.has(frame.id)
    );
    if (link) {
      const serverId = link.toServer.get(frame.id) as number;
      this.forget(link, serverId);
      this.send(link.server, { t: "unsub", id: serverId });
      return;
    }
    record.inboundSubscriptions.delete(frame.id);
  }

  private handleCancel(record: PortRecord<Meta>, frame: Extract<Frame, { t: "cancel" }>): void {
    const link = this.links.find(
      (candidate) => candidate.client === record && candidate.toServer.has(frame.id)
    );
    if (link) {
      const serverId = link.toServer.get(frame.id) as number;
      this.forget(link, serverId);
      this.send(link.server, { t: "cancel", id: serverId });
      return;
    }

    record.inflight.get(frame.id)?.abort();
    record.inflight.delete(frame.id);
  }

  // #endregion

  // #region links

  private matchingLinks(record: PortRecord<Meta>, route: string): LinkRecord<Meta>[] {
    return this.links.filter(
      (link) => link.client === record && link.table.rewrite(route) !== null
    );
  }

  private forward(
    record: PortRecord<Meta>,
    link: LinkRecord<Meta>,
    frame: RequestFrame | SubscribeFrame
  ): void {
    const match = link.table.rewrite(frame.route);
    if (!match) throw new BridgeError("NoRoute", `No route for "${frame.route}"`);

    const serverId = ++link.server.nextId;
    link.toServer.set(frame.id, serverId);
    link.toClient.set(serverId, frame.id);

    const entry: LinkEntry = {
      clientId: frame.id,
      serverId,
      routeFrom: frame.route,
      routeTo: match.to,
      kind: frame.t,
    };
    link.entries.set(serverId, entry);

    if (link.timeoutMs !== undefined && frame.t === "req") {
      entry.timer = setTimeout(() => this.expire(link, serverId), link.timeoutMs);
    }

    this.send(link.server, {
      ...frame,
      id: serverId,
      route: match.to,
      chain: [...frame.chain, record.id],
    });
  }

  private expire(link: LinkRecord<Meta>, serverId: number): void {
    const entry = link.entries.get(serverId);
    if (!entry) return;
    this.forget(link, serverId);

    this.send(link.server, { t: "cancel", id: serverId });

    const error: SerializedError = new BridgeError(
      "Timeout",
      `Bridge call "${entry.routeFrom}" timed out after ${link.timeoutMs}ms`
    ).toSerialized();

    if (entry.kind === "req") {
      this.send(link.client, { t: "res", id: entry.clientId, ok: false, error });
    } else {
      this.send(link.client, { t: "sres", id: entry.clientId, ok: false, error });
    }
  }

  private forget(link: LinkRecord<Meta>, serverId: number): void {
    const clientId = link.toClient.get(serverId);
    if (clientId === undefined) return;
    link.toClient.delete(serverId);
    link.toServer.delete(clientId);
    const entry = link.entries.get(serverId);
    if (entry?.timer) clearTimeout(entry.timer);
    link.entries.delete(serverId);
  }

  private removeLink(link: LinkRecord<Meta>): void {
    const index = this.links.indexOf(link);
    if (index === -1) return;
    this.links.splice(index, 1);

    for (const entry of link.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);

      // Tell the server to stop the work it is doing for this link.
      if (entry.kind === "req") {
        this.send(link.server, { t: "cancel", id: entry.serverId });
      } else {
        this.send(link.server, { t: "unsub", id: entry.serverId });
      }

      const error: SerializedError = new BridgeError(
        "BridgeClosed",
        `Link closed before "${entry.routeFrom}" completed`
      ).toSerialized();
      if (entry.kind === "req") {
        this.send(link.client, { t: "res", id: entry.clientId, ok: false, error });
      } else {
        this.send(link.client, { t: "sres", id: entry.clientId, ok: false, error });
      }
    }

    link.entries.clear();
    link.toServer.clear();
    link.toClient.clear();
  }

  // #endregion

  // #region local calls

  private requestLocal(route: string, args: unknown[]): Promise<unknown> {
    const target = this.resolveMount(route);
    if (!target) {
      return Promise.reject(new BridgeError("NoRoute", `No local mount for "${route}"`));
    }
    const handler = target.mount.handlers.get(target.relative);
    if (!handler) {
      return Promise.reject(new BridgeError("NoHandler", `No handler for "${route}"`));
    }
    try {
      return Promise.resolve(
        handler(
          {
            route,
            origin: this.localOrigin,
            signal: new AbortController().signal,
            peer: "local",
          },
          ...args
        )
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private subscribeLocal(
    route: string,
    callback: (...args: unknown[]) => void,
    onError?: (error: BridgeError) => void
  ): () => void {
    if (!this.resolveMount(route)) {
      const error = new BridgeError("NoRoute", `No local mount for "${route}"`);
      if (onError) queueMicrotask(() => onError(error));
      else LOGGER.warn({ err: error }, "Bridge subscription failed");
      return () => {};
    }

    const id = ++this.localSubSeq;
    this.localSubs.set(id, { route, callback });
    return () => {
      this.localSubs.delete(id);
    };
  }

  private requestVia(
    record: PortRecord<Meta>,
    route: string,
    args: unknown[],
    options?: ConnectOptions
  ): Promise<unknown> {
    if (this.closed || record.closed) {
      return Promise.reject(
        new BridgeError("BridgeClosed", `Port "${record.id}" is no longer available`)
      );
    }
    return new Promise((resolve, reject) => {
      const id = ++record.nextId;
      const timer =
        options?.timeoutMs !== undefined
          ? setTimeout(() => {
              if (!record.pending.delete(id)) return;
              this.send(record, { t: "cancel", id });
              reject(
                new BridgeError(
                  "Timeout",
                  `Bridge call "${route}" timed out after ${options.timeoutMs}ms`
                )
              );
            }, options.timeoutMs)
          : undefined;

      record.pending.set(id, { resolve, reject, timer });
      this.send(record, { t: "req", id, route, args, chain: [record.id] });
    });
  }

  private subscribeVia(
    record: PortRecord<Meta>,
    route: string,
    callback: (...args: unknown[]) => void,
    onError?: (error: BridgeError) => void
  ): () => void {
    if (this.closed || record.closed) {
      const error = new BridgeError("BridgeClosed", `Port "${record.id}" is no longer available`);
      if (onError) queueMicrotask(() => onError(error));
      else LOGGER.warn({ err: error }, "Bridge subscription failed");
      return () => {};
    }
    const id = ++record.nextId;
    record.outboundSubscriptions.set(id, { route, callback, onError });
    this.send(record, { t: "sub", id, route, chain: [record.id] });

    return () => {
      if (!record.outboundSubscriptions.delete(id)) return;
      this.send(record, { t: "unsub", id });
    };
  }

  // #endregion

  // #region emit

  private createEmitter(route: string): unknown {
    const build = (path: string[]): unknown => {
      const target = (...args: unknown[]): void => {
        this.emit(route, path.join("."), args);
      };
      return new Proxy(target, {
        get(_target, property) {
          if (typeof property === "symbol") return undefined;
          return build([...path, property]);
        },
      });
    };
    return build([]);
  }

  private emit(route: string, suffix: string, args: readonly unknown[]): void {
    const eventRoute = suffix ? `${route}.${suffix}` : route;

    for (const record of this.ports.values()) {
      for (const [id, subscription] of record.inboundSubscriptions) {
        if (subscription.route !== eventRoute) continue;
        this.send(record, { t: "evt", id, payload: args });
      }
    }

    for (const subscription of this.localSubs.values()) {
      if (subscription.route !== eventRoute) continue;
      try {
        subscription.callback(...args);
      } catch (error) {
        LOGGER.warn({ err: serializeError(error) }, "Bridge event subscriber threw");
      }
    }
  }

  private dropSubscriptions(route: string): void {
    for (const record of this.ports.values()) {
      for (const [id, subscription] of record.inboundSubscriptions) {
        if (subscription.route === route || subscription.route.startsWith(`${route}.`)) {
          record.inboundSubscriptions.delete(id);
        }
      }
    }
    for (const [id, subscription] of this.localSubs) {
      if (subscription.route === route || subscription.route.startsWith(`${route}.`)) {
        this.localSubs.delete(id);
      }
    }
  }

  // #endregion

  // #region helpers

  private resolveMount(route: string): { mount: MountRecord<Meta>; relative: string } | null {
    let best: MountRecord<Meta> | null = null;
    for (const mount of this.mounts.values()) {
      if (route === mount.route || route.startsWith(`${mount.route}.`)) {
        if (!best || mount.route.length > best.route.length) best = mount;
      }
    }
    if (!best) return null;
    const relative = route === best.route ? "" : route.slice(best.route.length + 1);
    return { mount: best, relative };
  }

  private originFor(record: PortRecord<Meta>, chain: readonly string[]): Origin<Meta> {
    return { bridgeId: record.origin.bridgeId, chain, meta: record.origin.meta };
  }

  private send(record: PortRecord<Meta>, frame: Frame): void {
    if (record.closed) return;
    const session = record.session;
    record.bridge.send(session === undefined ? frame : { ...frame, session });
  }

  private fail(record: PortRecord<Meta>, id: number, code: string, message: string): void {
    this.send(record, {
      t: "res",
      id,
      ok: false,
      error: new BridgeError(code, message).toSerialized(),
    });
  }

  private failSub(record: PortRecord<Meta>, id: number, code: string, message: string): void {
    this.send(record, {
      t: "sres",
      id,
      ok: false,
      error: new BridgeError(code, message).toSerialized(),
    });
  }

  private requirePort(port: Port<Meta>): PortRecord<Meta> {
    const record = this.portRecords.get(port);
    if (!record || this.ports.get(record.id) !== record) {
      throw new BridgeError("UnknownPort", "The port does not belong to this hub or is disposed");
    }
    return record;
  }

  private detach(record: PortRecord<Meta>): void {
    if (this.ports.get(record.id) !== record) return;
    this.ports.delete(record.id);
    record.off();

    for (const controller of record.inflight.values()) controller.abort();
    record.inflight.clear();

    // Links are removed before the port is marked closed so their terminal
    // frames can still reach the peer.
    for (let index = this.links.length - 1; index >= 0; index -= 1) {
      const link = this.links[index];
      if (link.client === record || link.server === record) this.removeLink(link);
    }

    record.closed = true;

    for (const pending of record.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new BridgeError("BridgeClosed", `Port "${record.id}" was disposed`));
    }
    record.pending.clear();
    record.inboundSubscriptions.clear();
    record.outboundSubscriptions.clear();
    record.seenSessions.clear();
    record.bridge.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new BridgeError("HubClosed", "The hub is disposed");
  }

  // #endregion
}

export function createHub<Meta = unknown>(options: { localMeta?: Meta } = {}): HubImpl<Meta> {
  return new HubImpl<Meta>(options);
}
