import { LyricsContract } from "@shared/contracts/lyrics-api";
import { lyricsDispatcher } from "../../lyrics";
import { mountIpcHandlers } from "../window";

export function registerLyricsHandlers(wnd: Electron.BrowserWindow) {
  const mount = mountIpcHandlers<LyricsContract>(wnd.webContents, "lyrics", {
    requestFullUpdate: async () => {
      mount.emit.lyricsStoreUpdate(lyricsDispatcher.lyrics);
      mount.emit.sloganUpdate(lyricsDispatcher.slogan);
      mount.emit.playStateUpdate(lyricsDispatcher.playState);
      mount.emit.timeUpdate(lyricsDispatcher.time);
      mount.emit.playbackRateUpdate(lyricsDispatcher.playbackRate);
    },
  });

  const unlistenLyricsUpdate = lyricsDispatcher.on("lyricsupdate", (e) => {
    mount.emit.lyricsStoreUpdate(e.data);
  });
  const unlistenSloganUpdate = lyricsDispatcher.on("sloganupdate", (e) => {
    mount.emit.sloganUpdate(e.data);
  });
  const unlistenPlayStateUpdate = lyricsDispatcher.on("playstateupdate", (e) => {
    mount.emit.playStateUpdate(e.data);
  });
  const unlistenTimeUpdate = lyricsDispatcher.on("timeupdate", (e) => {
    LOGGER.trace({ time: e.data }, "Forwarded lyrics time update");
    mount.emit.timeUpdate(e.data);
  });
  const unlistenPlaybackRateUpdate = lyricsDispatcher.on("playbackratechange", (e) => {
    mount.emit.playbackRateUpdate(e.data);
  });

  LOGGER.debug({ listeners: 5, prefix: "lyrics" }, "Lyrics bridge listeners installed");

  wnd.on("closed", () => {
    unlistenLyricsUpdate();
    unlistenSloganUpdate();
    unlistenPlayStateUpdate();
    unlistenTimeUpdate();
    unlistenPlaybackRateUpdate();
  });
}
