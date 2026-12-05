import Emittery from "emittery";

import { SETTINGS_DEFAULTS, type Settings } from "@shared/settings/defaults";
import { SettingsEvents } from "@shared/types/settings";
import { createKeyvStore, type Store } from "./database/KeyvStore";
import { registerShutdownTask } from "./lifecycle";

/**
 * The settings store.
 *
 * Keys declared in `SETTINGS_DEFAULTS` are typed from their default; any other
 * key (plugins, forward compatibility) resolves to `unknown`. The single
 * generic signature keeps a wrong value for a known key an error while leaving
 * the store open to unknown keys.
 */
export type SettingsStore = Store<Settings>;

export let kv: SettingsStore;
export let events: Emittery<SettingsEvents>;

// Close the settings store on shutdown. Registered here rather than in
// `initialize` so it can only ever be added once.
registerShutdownTask({
  name: "settings-store",
  timeoutMs: 1000,
  run: async () => {
    await kv?.disconnect();
  },
});

export function initialize() {
  LOGGER.debug(
    { entries: Object.keys(SETTINGS_DEFAULTS).length },
    "Initializing the settings store"
  );

  const store = createKeyvStore<Settings>("settings", { defaults: SETTINGS_DEFAULTS });
  kv = store.kv;
  events = store.events;
  events.on("change", ({ data }) => {
    LOGGER.debug({ key: data.key }, "Setting updated");
  });
}
