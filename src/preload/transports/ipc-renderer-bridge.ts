/**
 * Preload side of the IPC bridge: a single peer representing the main process.
 */

import { ipcRenderer } from "electron";

import { BRIDGE_IPC_CHANNEL } from "@shared/bridge/constants";
import type { Bridge, BridgeInfo } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import type { Frame } from "@shared/bridge/protocol";

export class IpcRendererBridge implements Bridge<Realm> {
  readonly info: BridgeInfo<Realm> = {
    id: "ipc-renderer",
    // From the preload this bridge's peer is the main process.
    meta: { process: "main", world: "main" },
  };

  send(frame: Frame): void {
    ipcRenderer.send(BRIDGE_IPC_CHANNEL, frame);
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, frame: Frame): void => handler(frame);
    ipcRenderer.on(BRIDGE_IPC_CHANNEL, listener);
    return () => {
      ipcRenderer.off(BRIDGE_IPC_CHANNEL, listener);
    };
  }

  close(): void {
    // The preload shares the renderer lifetime; the hub detaches on unload.
  }
}
