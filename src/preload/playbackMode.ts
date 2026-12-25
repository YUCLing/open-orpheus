import { contextBridge, ipcRenderer } from "electron";

import { isPlaybackMode } from "@shared/playbackMode";
import type { ReactFiberNode } from "@shared/reactHook";
import type { PlaybackMode } from "@shared/types/playback-mode";
import { toError } from "@shared/util/error";

import { channel } from "./util";

let command: ((mode: PlaybackMode) => Promise<void>) | undefined;

const bridgeApi = {
  // Validate the page's raw mode in the main process.
  reportMode: (mode: string) => ipcRenderer.send("player.playbackmodechange", mode),
  onCommand: (handler: (mode: PlaybackMode) => Promise<void>) => {
    command = handler;
  },
};

export type PlaybackModeBridgeApi = typeof bridgeApi;

interface PlayingStore {
  getState(): { playing?: { playingMode?: unknown } };
  dispatch(action: { type: string; payload: { playingMode: PlaybackMode } }): unknown;
  subscribe(listener: () => void): () => void;
}

/**
 * Runs in the page's main world: keep runtime dependencies inside this function.
 * Read the mounted React tree to find the Provider store or dva route's app.
 * All playback changes go through the page's own playing model.
 */
export function installPlaybackModeBridgeInMainWorld(api: PlaybackModeBridgeApi): string | null {
  try {
    window.OpenOrpheus.ReactHook.register(
      ({ react }) => {
        let store: PlayingStore | undefined;
        let previous: unknown;

        const playingStore = (value: unknown): PlayingStore | undefined => {
          if (!value || typeof value !== "object") return undefined;
          const candidate = value as Partial<PlayingStore>;
          if (
            typeof candidate.getState !== "function" ||
            typeof candidate.dispatch !== "function" ||
            typeof candidate.subscribe !== "function"
          ) {
            return undefined;
          }
          try {
            return typeof candidate.getState().playing?.playingMode === "string"
              ? (value as PlayingStore)
              : undefined;
          } catch {
            return undefined;
          }
        };

        const findStore = (fiber: ReactFiberNode): PlayingStore | undefined => {
          const props = fiber.memoizedProps;
          if (!props || typeof props !== "object") return undefined;
          const record = props as Record<string, unknown>;
          const app = record.app as { _store?: unknown } | undefined;
          return playingStore(record.store) ?? playingStore(app?._store);
        };

        const rootFiber = () => react.rootFiberOf(document.querySelector("#root") ?? document.body);

        const connect = (candidate: PlayingStore): boolean => {
          const report = (): void => {
            if (!store) return;
            try {
              const mode = store.getState().playing?.playingMode;
              if (typeof mode !== "string" || mode === previous) return;
              api.reportMode(mode);
              previous = mode;
            } catch (err) {
              // Subscribers run inside the page's dispatch; keep its actions running.
              console.warn("Open Orpheus: failed to report the playback mode", err);
            }
          };

          try {
            candidate.subscribe(report);
            api.onCommand(async (mode) => {
              await candidate.dispatch({
                type: "playing/switchPlayingMode",
                payload: { playingMode: mode },
              });
            });
          } catch (err) {
            console.warn("Open Orpheus: failed to connect to the playing store", err);
            return false;
          }
          store = candidate;
          report();
          return true;
        };

        // Retry until the page mounts. The connected subscription lives with
        // the document, including a back/forward-cache restore.
        return react.waitForFiber(
          rootFiber,
          findStore,
          (found) => {
            connect(found);
          },
          {
            onTimeout() {
              console.warn("Open Orpheus: renderer playback-mode integration is unavailable");
            },
          }
        );
      },
      { id: "open-orpheus.playback-mode" }
    );
    return null;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

/**
 * Inject the playback-mode integration into the page's main world.
 *
 * Must run after the React hook runtime is installed and only for the main
 * application page.
 */
export function installPlaybackModeIntegration(): void {
  if (channel !== "main") return;
  try {
    const error = contextBridge.executeInMainWorld({
      func: installPlaybackModeBridgeInMainWorld,
      args: [bridgeApi],
    }) as unknown;
    if (typeof error === "string" && error.length > 0) {
      LOGGER.warn({ error }, "Playback-mode integration failed in the main world");
    }
  } catch (error) {
    LOGGER.warn({ err: error }, "Failed to install playback-mode integration");
  }
}

if (channel === "main") {
  ipcRenderer.on("player.playbackmode", (_event, mode: unknown) => {
    if (!isPlaybackMode(mode)) return;
    if (!command) {
      LOGGER.warn("Renderer playback-mode integration is not ready");
      return;
    }
    void command(mode).catch((err) => {
      LOGGER.warn({ err: toError(err) }, "Renderer rejected playback-mode change");
    });
  });
}
