/**
 * Preload side of the main-world boundary.
 *
 * Constructing a `MainWorldBridge` is what installs `window.__ooBridge`; a
 * window whose preload never creates one never exposes the key. There is one
 * surface per document, created lazily and kept for the document lifetime so
 * captured references stay valid across a bridge recreate. Only the backend is
 * rebound by a later constructor.
 */

import { contextBridge } from "electron";

import type { Bridge, BridgeInfo } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import { BridgeError, serializeError, type Frame, type Result } from "@shared/bridge/protocol";

export interface MainWorldSurface {
  request(route: string, args: unknown[]): Promise<Result>;
  subscribe(route: string, callback: (payload: unknown) => void): number;
  unsubscribe(id: number): void;
}

const DEFAULT_KEY = "__ooBridge";

let surface: MainWorldSurface | null = null;
let currentBridge: MainWorldBridge | null = null;

function setCurrentBridge(bridge: MainWorldBridge | null): void {
  currentBridge = bridge;
}

export const MAIN_WORLD_BRIDGE_ID = "main-world";

export class MainWorldBridge implements Bridge<Realm> {
  readonly info: BridgeInfo<Realm> = {
    id: MAIN_WORLD_BRIDGE_ID,
    meta: { process: "renderer", world: "main" },
  };

  private readonly handlers = new Set<(frame: Frame) => void>();
  private readonly pending = new Map<number, (result: Result) => void>();
  private readonly subscriptions = new Map<number, (payload: unknown) => void>();
  private nextId = 0;
  private closed = false;

  constructor(options: { key?: string } = {}) {
    if (currentBridge) {
      throw new BridgeError(
        "MainWorldBridgeAlreadyCreated",
        "Only one MainWorldBridge can exist per preload document"
      );
    }

    if (!surface) {
      surface = createSurface();
      contextBridge.exposeInMainWorld(options.key ?? DEFAULT_KEY, surface);
    }

    setCurrentBridge(this);
  }

  /** Deliver a frame from the hub as if it came from the main world. */
  inject(frame: Frame): void {
    if (this.closed) return;
    for (const handler of this.handlers) handler(frame);
  }

  send(frame: Frame): void {
    switch (frame.t) {
      case "res": {
        const resolve = this.pending.get(frame.id);
        if (!resolve) return;
        this.pending.delete(frame.id);
        resolve(frame.ok ? { ok: true, value: frame.value } : { ok: false, error: frame.error });
        return;
      }
      case "sres": {
        if (frame.ok) return;
        LOGGER.warn(
          { err: frame.error, bridge: this.info.id },
          "Main-world bridge subscription failed"
        );
        return;
      }
      case "evt": {
        const callback = this.subscriptions.get(frame.id);
        if (!callback) return;
        try {
          callback(frame.payload);
        } catch (error) {
          LOGGER.warn({ err: serializeError(error) }, "Main-world bridge subscriber threw");
        }
        return;
      }
      default:
        return;
    }
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.clear();
    this.subscriptions.clear();

    const error = new BridgeError(
      "BridgeClosed",
      "The main-world bridge was disposed"
    ).toSerialized();
    for (const resolve of this.pending.values()) resolve({ ok: false, error });
    this.pending.clear();

    if (currentBridge === this) setCurrentBridge(null);
  }

  // #region surface API

  request(route: string, args: unknown[]): Promise<Result> {
    if (this.closed) {
      return Promise.resolve({
        ok: false,
        error: new BridgeError("BridgeClosed", "The main-world bridge was disposed").toSerialized(),
      });
    }

    const id = ++this.nextId;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.inject({ t: "req", id, route, args, chain: [this.info.id] });
    });
  }

  subscribe(route: string, callback: (payload: unknown) => void): number {
    if (this.closed) return -1;
    const id = ++this.nextId;
    this.subscriptions.set(id, callback);
    this.inject({ t: "sub", id, route, chain: [this.info.id] });
    return id;
  }

  unsubscribe(id: number): void {
    if (id < 0) return;
    if (!this.subscriptions.delete(id)) return;
    this.inject({ t: "unsub", id });
  }
  // #endregion
}

function createSurface(): MainWorldSurface {
  const requireActive = (): MainWorldBridge => {
    if (!currentBridge) {
      throw new BridgeError(
        "BridgeClosed",
        "No MainWorldBridge is currently attached in this window"
      );
    }
    return currentBridge;
  };

  return {
    request: (route, args) => {
      try {
        return requireActive().request(route, args);
      } catch (error) {
        return Promise.resolve({ ok: false, error: serializeError(error) });
      }
    },
    subscribe: (route, callback) => {
      try {
        return requireActive().subscribe(route, callback);
      } catch (error) {
        LOGGER.warn({ err: serializeError(error) }, "Main-world bridge subscribe failed");
        return -1;
      }
    },
    unsubscribe: (id) => {
      currentBridge?.unsubscribe(id);
    },
  };
}
