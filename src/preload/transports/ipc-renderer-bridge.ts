/**
 * Preload side of the IPC bridge: a single peer representing the main process.
 */

import { ipcRenderer } from "electron";

import { BRIDGE_IPC_CHANNEL } from "@shared/bridge/constants";
import type { Bridge, BridgeInfo } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import type { Frame } from "@shared/bridge/protocol";

function createSessionId(): string {
  const crypto = globalThis.crypto as Crypto | undefined;
  return (
    crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

export class IpcRendererBridge implements Bridge<Realm> {
  readonly info: BridgeInfo<Realm> = {
    id: "ipc-renderer",
    // From the preload this bridge's peer is the main process.
    meta: { process: "main", world: "main" },
  };

  private readonly session = createSessionId();

  send(frame: Frame): void {
    ipcRenderer.send(BRIDGE_IPC_CHANNEL, { ...frame, session: this.session });
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, frame: Frame): void => {
      if (frame?.session !== undefined && frame.session !== this.session) return;
      handler(frame);
    };
    ipcRenderer.on(BRIDGE_IPC_CHANNEL, listener);
    return () => {
      ipcRenderer.off(BRIDGE_IPC_CHANNEL, listener);
    };
  }

  close(): void {
    // The preload shares the renderer lifetime; the hub detaches on unload.
  }
}
