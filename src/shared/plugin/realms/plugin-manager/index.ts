import type { PluginRegistry, Registry } from "@shared/plugin/registry";

/**
 * Host-owned publisher for a plugin's main-world API.
 *
 * Mounts are scoped to the current activation epoch: the loader disposes them
 * when the plugin deactivates, so a disable/enable cycle replaces the handlers
 * instead of rebinding a `window` key.
 */
export interface PluginMainWorldHost {
  mount(route: string, impl: Record<string, unknown>): { dispose(): void };
}

/** Everything a plugin's plugin-manager-realm module is handed. */
export interface PluginRuntime {
  /** The generated interface registry for the plugin-manager realm. */
  registry: Registry;
  /** The plugin-manager realm's plugin-contributed exports, keyed by plugin id. */
  plugins: PluginRegistry;
  /** Publishes APIs to this window's renderer main world. */
  mainWorld: PluginMainWorldHost;
}

/**
 * The named exports a plugin's plugin-manager entry must provide.
 *
 * Entries are evaluated as CJS preload bundles and run inside the plugin
 * manager window's preload context.
 */
export interface PluginModule {
  activate(runtime: PluginRuntime): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
