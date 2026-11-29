import { SettingsContract } from "@shared/contracts/settings-api";
import { kv, events } from "../../settings";
import { mountIpcHandlers } from "../window";

export function registerSettingsHandlers(wnd: Electron.BrowserWindow) {
  const mount = mountIpcHandlers<SettingsContract>(wnd.webContents, "settings", {
    async get(_ctx, key) {
      return await kv.get(key);
    },
    async set(_ctx, key, value) {
      return await kv.set(key, value);
    },
    async setMany(_ctx, entries) {
      return await kv.setMany(entries);
    },
    async delete(_ctx, key) {
      return await kv.delete(key);
    },
    async deleteMany(_ctx, key) {
      return await kv.deleteMany(key);
    },
  });

  const unlistenChange = events.on("change", (e) => {
    LOGGER.debug({ key: e.data.key }, "Forwarded settings change");
    mount.emit.change(e.data.key, e.data.value);
  });
  const unlistenDelete = events.on("delete", (e) => {
    LOGGER.debug({ key: e.data.key }, "Forwarded settings deletion");
    mount.emit.delete(e.data.key);
  });

  wnd.on("closed", () => {
    unlistenChange();
    unlistenDelete();
  });
}
