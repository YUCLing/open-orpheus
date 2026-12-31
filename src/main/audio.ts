import path, { join } from "node:path";
import { readFile } from "node:fs/promises";

import { Protocol } from "electron";
import mime from "mime";

import type { AudioPlayInfo } from "@shared/audio/types";
import { sanitizeRelativePath } from "./util/path";
import { data as dataDir, pack as packageDir } from "./folders";
import { events as lifecycleEvents, registerShutdownTask } from "./lifecycle";
import { kv as settings } from "./settings";
import { SETTINGS } from "@shared/settings";
import { toError } from "@shared/util/error";
import { decodeNcae } from "./ncae";
import { registerIpcHandlers } from "./bridge/register";
import type { Av3aContract } from "@shared/contracts/av3a-api";
import { MediaSourceService } from "./audio/MediaSourceService";
import { Av3aPlaybackHost } from "./av3a/Av3aPlaybackHost";
import { isAv3aFile } from "./av3a/detect";

/**
 * The two playback sources are distinct and mutually exclusive. The renderer
 * is the router: `Player` sniffs/classifies the play info and tells us which
 * source service a load targets. Each source service owns its whole lifecycle:
 *  - `MediaSourceService` serves the hidden `<audio>` element over `audio://audio`.
 *  - `Av3aPlaybackHost` runs the AV3A decode utility process (direct renderer
 *    channel) and is started by the renderer through the `av3a` bridge.
 * This module only wires them to IPC + the protocol; it holds no source state.
 */
const mediaSourceService = new MediaSourceService();
const av3aPlaybackHost = new Av3aPlaybackHost();

/**
 * Stop both source services and wait for their retired tracks' temp files to be
 * deleted (and any cache copy to finish). Without this those files are only
 * reclaimed by the next launch's cleanup.
 */
registerShutdownTask({
  name: "audio-sources",
  run: async () => {
    await av3aPlaybackHost.dispose();
    await mediaSourceService.dispose();
  },
});

export async function readEffect(pathInfo: { path: string; pathtype: number }) {
  if (pathInfo.pathtype !== 2) {
    throw new Error("Unsupported audio.readEffect pathtype: " + pathInfo.pathtype);
  }
  const path = sanitizeRelativePath(dataDir, pathInfo.path);
  if (path === false) {
    throw new Error("Illegal path: " + pathInfo.path);
  }
  if (pathInfo.path.endsWith(".ncae")) {
    try {
      const content = await readFile(path);
      const ncae = await decodeNcae(content);
      return ncae;
    } catch (err) {
      throw new Error("Failed to load NCAE", {
        cause: err,
      });
    }
  }
  return await readFile(path, {
    encoding: "utf-8",
  });
}

export default function registerAudioStreamerScheme(protocol: Protocol) {
  protocol.handle("audio", async (request) => {
    const requestUrl = new URL(request.url);

    switch (requestUrl.hostname) {
      case "worklet": {
        const workletPath = path.join(
          import.meta.dirname,
          "worklets",
          path.normalize(requestUrl.pathname)
        );
        try {
          const isWasm = workletPath.endsWith(".wasm");
          const content = await readFile(workletPath, isWasm ? null : "utf-8");
          return new Response(content, {
            status: 200,
            headers: {
              "Content-Type": isWasm ? "application/wasm" : "application/javascript",
            },
          });
        } catch (e) {
          LOGGER.debug({ scheme: "audio", path: workletPath }, "Failed to get worklet: %s", e);
          return new Response("Failed to load worklet", { status: 500 });
        }
      }
      case "audio": {
        return mediaSourceService.serve(request);
      }
      case "resource": {
        const type = mime.getType(requestUrl.pathname);
        if (!type?.startsWith("audio/"))
          return new Response("Unsupported resource", { status: 400 });

        const fullPath = sanitizeRelativePath(join(packageDir, "resource"), requestUrl.pathname);
        if (fullPath === false) return new Response("Not Found", { status: 404 });

        try {
          const content = await readFile(fullPath);
          return new Response(content, {
            headers: {
              "Content-Type": type,
            },
          });
        } catch (err) {
          LOGGER.warn(
            { err: toError(err), path: requestUrl.pathname },
            "Failed to read audio resource"
          );
          return new Response(toError(err).message, { status: 500 });
        }
      }
    }
    return new Response("Not Found", { status: 404 });
  });
}

lifecycleEvents.on("mainwindowcreated", (e) => {
  const mainWindow = e.data;
  mainWindow.webContents.ipc.handle("audio.setDevice", async (e, deviceId) => {
    LOGGER.info({ deviceId }, "Audio output device changed");
    return settings.set(SETTINGS.kAudioCurrentDevice, deviceId);
  });

  mainWindow.webContents.ipc.handle("audio.getDevice", async () => {
    return settings.get(SETTINGS.kAudioCurrentDevice);
  });

  mainWindow.webContents.ipc.handle(
    "audio.readEffect",
    async (
      event,
      pathInfo: {
        pathtype: number;
        path: string;
      }
    ) => {
      try {
        return await readEffect(pathInfo);
      } catch (err) {
        LOGGER.error({ err: toError(err), pathInfo }, `Failed to read audio effect`);
        return null;
      }
    }
  );

  mainWindow.webContents.ipc.handle("audio.isAv3aFile", async (_event, filePath: unknown) => {
    if (typeof filePath !== "string" || filePath.length === 0) return false;
    try {
      return await isAv3aFile(filePath);
    } catch (err) {
      LOGGER.debug({ err: toError(err), path: filePath }, `Failed to sniff file for AV3A`);
      return false;
    }
  });

  mainWindow.webContents.ipc.handle(
    "audio.updatePlayInfo",
    async (_event, playInfo: AudioPlayInfo | null, engine: "media" | "av3a") => {
      // A new load always retires the previous source service first. Stopping either is
      // cheap when idle. The renderer awaits this handler before starting the
      // new source service, so this retirement always lands before it.
      void av3aPlaybackHost.stop();
      void mediaSourceService.stop();
      if (!playInfo) return;

      // The renderer is the router (it sniffs local files / reads
      // `audioFormat`) and tells us which source service this load targets; main never
      // re-derives it. AV3A is decoded by a dedicated utility process
      // (Av3aPlaybackHost) and started by the renderer through the `av3a` bridge once
      // its worklet + channel are ready, so nothing is registered here — the
      // <audio> element is never pointed at an AV3A stream.
      if (engine === "av3a") {
        LOGGER.debug(
          { songId: playInfo.songId, source: playInfo.type === 4 ? "url" : "local" },
          "Routing playback to the AV3A playback host"
        );
        return;
      }
      LOGGER.debug(
        { songId: playInfo.songId, source: playInfo.type === 4 ? "url" : "local" },
        "Routing playback to the media source service"
      );
      await mediaSourceService.activate(playInfo);
    }
  );

  registerIpcHandlers<Av3aContract>(mainWindow.webContents, "av3a", {
    start: async (_event, playInfo: AudioPlayInfo) => {
      await av3aPlaybackHost.start(playInfo);
    },
    stop: async () => {
      await av3aPlaybackHost.stop();
    },
  });
});
