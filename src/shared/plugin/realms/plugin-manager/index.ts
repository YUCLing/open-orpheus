import type { PreloadRealmModule, PreloadRealmRuntime } from "../common/index";

export type { PluginMainWorldHost } from "../common/index";

/** Everything a plugin's plugin-manager-realm module is handed. */
export type PluginRuntime = PreloadRealmRuntime;

/**
 * The named exports a plugin's plugin-manager entry must provide.
 *
 * Entries are evaluated as CJS preload bundles and run inside the plugin
 * manager window's preload context.
 */
export type PluginModule = PreloadRealmModule;
