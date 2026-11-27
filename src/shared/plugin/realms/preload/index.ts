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

/** Everything a plugin's preload-realm module is handed. */
export interface PluginRuntime {
  /** The generated interface registry for the preload realm. */
  registry: Registry;
  /** The preload realm's plugin-contributed exports, keyed by plugin id. */
  plugins: PluginRegistry;
  /**
   * Publish an API to this window's renderer main world. The bridge and its
   * `__ooBridge` surface are created lazily on the first mount, so a realm that
   * publishes nothing never exposes it.
   */
  mainWorld: PluginMainWorldHost;
}

/**
 * The named exports a plugin's preload entry must provide.
 *
 * Preload entries are evaluated as CJS bundles; the plugin exposes the same
 * `activate`/`deactivate` lifecycle as the main realm.
 */
export interface PluginModule {
  activate(runtime: PluginRuntime): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
