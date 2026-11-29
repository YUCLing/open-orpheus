/**
 * Main-process side of the IPC bridge.
 *
 * One `IpcMainBridge` exists per `WebContents`; frames from a renderer are
 * dispatched to the bridge registered for that sender. Outbound frames are
 * addressed to the owning `WebContents`.
 */

import { ipcMain } from "electron";

import { BRIDGE_IPC_CHANNEL } from "@shared/bridge/constants";
import type { Bridge, BridgeInfo } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import type { Frame } from "@shared/bridge/protocol";

const bridges = new Map<number, IpcMainBridge>();
let listening = false;

function ensureListener(): void {
  if (listening) return;
  listening = true;

  ipcMain.on(BRIDGE_IPC_CHANNEL, (event, frame: Frame) => {
    const bridge = bridges.get(event.sender.id);
    if (!bridge) {
      LOGGER.warn({ senderId: event.sender.id }, "Bridge frame from an unattached renderer");
      return;
    }
    bridge.receive(frame);
  });
}

export class IpcMainBridge implements Bridge<Realm> {
  readonly info: BridgeInfo<Realm>;

  private readonly handlers = new Set<(frame: Frame) => void>();
  private readonly seenSessions = new Set<string>();
  private session: string | null = null;
  private destroyed = false;

  constructor(private readonly contents: Electron.WebContents) {
    ensureListener();

    this.info = {
      id: `ipc-main:${contents.id}`,
      // From the main process this bridge's peer is the renderer preload.
      meta: { process: "renderer", world: "isolated", windowId: contents.id },
    };

    bridges.set(contents.id, this);
    contents.once("destroyed", () => this.close());
  }

  send(frame: Frame): void {
    if (this.destroyed || this.contents.isDestroyed()) return;
    this.contents.send(
      BRIDGE_IPC_CHANNEL,
      this.session && frame.session === undefined ? { ...frame, session: this.session } : frame
    );
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.handlers.clear();
    this.seenSessions.clear();
    this.session = null;
    if (bridges.get(this.contents.id) === this) bridges.delete(this.contents.id);
  }

  /** Called by the shared IPC listener when a frame arrives from this sender. */
  receive(frame: Frame): void {
    if (typeof frame !== "object" || frame === null) {
      LOGGER.warn({ senderId: this.contents.id }, "Bridge dropped a non-object frame");
      return;
    }
    const session = (frame as { session?: unknown }).session;
    if (typeof session === "string" && session !== this.session) {
      // Frames from a document that already reloaded must not reach the hub.
      if (this.seenSessions.has(session)) return;
      this.seenSessions.add(session);
      this.session = session;
    }
    for (const handler of this.handlers) handler(frame);
  }
}
