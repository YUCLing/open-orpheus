import type { PreloadRealmModule, PreloadRealmRuntime } from "../common/index";

export type { PluginMainWorldHost } from "../common/index";

/** Everything a plugin's preload-realm module is handed. */
export type PluginRuntime = PreloadRealmRuntime;

/**
 * The named exports a plugin's preload entry must provide.
 *
 * Preload entries are evaluated as CJS bundles; the plugin exposes the same
 * `activate`/`deactivate` lifecycle as the main realm.
 */
export type PluginModule = PreloadRealmModule;
