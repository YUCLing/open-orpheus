import type { Settings } from "@shared/settings/defaults";

import type { StoreContract } from "./store-api";

/** Settings, typed by the keys and values declared in `SETTINGS_DEFAULTS`. */
export type SettingsContract = StoreContract<Settings>;
