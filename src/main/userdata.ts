import Emittery from "emittery";

import type { Userdata } from "@shared/userdata";
import { createKeyvStore, type Store, type StoreEvents } from "./database/KeyvStore";
import { registerShutdownTask } from "./lifecycle";

/**
 * The user's data store.
 *
 * It shares the native database with the settings store but uses its own
 * namespace. Unlike settings, user values have no defaults: a missing value is
 * simply `undefined`.
 */
export let kv: Store<Userdata>;
export let events: Emittery<StoreEvents>;

// Close the userdata store on shutdown. Registered here rather than in
// `initialize` so it can only ever be added once.
registerShutdownTask({
  name: "userdata-store",
  timeoutMs: 1000,
  run: async () => {
    await kv?.disconnect();
  },
});

export function initialize() {
  const store = createKeyvStore<Userdata>("userdata");
  kv = store.kv;
  events = store.events;
  events.on("change", ({ data }) => {
    LOGGER.debug({ key: data.key }, "Userdata updated");
  });
}
