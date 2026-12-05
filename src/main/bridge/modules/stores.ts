import type Emittery from "emittery";

import type { StoreContract } from "@shared/contracts/store-api";
import { events as settingsEvents, kv as settings } from "../../settings";
import { events as userdataEvents, kv as userdata } from "../../userdata";
import type { Store, StoreEvents, StoreSchema } from "../../database/KeyvStore";
import { mountIpcHandlers } from "../window";

/**
 * Mounts one store namespace under its own prefix.
 *
 * Every namespace gets the same commands and events; only the prefix (and the
 * store behind it) differs.
 */
function mountStore<S extends StoreSchema>(
  wnd: Electron.BrowserWindow,
  prefix: string,
  store: Store<S>,
  events: Emittery<StoreEvents>
) {
  const mount = mountIpcHandlers<StoreContract<S>>(wnd.webContents, prefix, {
    async get(_ctx, key) {
      return await store.get(key);
    },
    async set(_ctx, key, value) {
      return await store.set(key, value);
    },
    async setMany(_ctx, entries) {
      return await store.setMany(entries);
    },
    async delete(_ctx, key) {
      return await store.delete(key);
    },
    async deleteMany(_ctx, keys) {
      return await store.deleteMany(keys);
    },
  });

  const unlistenChange = events.on("change", ({ data }) => {
    mount.emit.change(data.key, data.value);
  });
  const unlistenDelete = events.on("delete", ({ data }) => {
    mount.emit.delete(data.key);
  });

  wnd.on("closed", () => {
    unlistenChange();
    unlistenDelete();
  });
}

/** Mounts the settings store for one window. */
export function registerSettingsHandlers(wnd: Electron.BrowserWindow): void {
  mountStore(wnd, "settings", settings, settingsEvents);
}

/** Mounts the userdata store for one window. */
export function registerUserdataHandlers(wnd: Electron.BrowserWindow): void {
  mountStore(wnd, "userdata", userdata, userdataEvents);
}
