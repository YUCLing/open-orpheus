import type { PluginRegistry, Registry } from "@shared/plugin/registry";

/**
 * Host-owned publisher for a plugin's renderer main world.
 *
 * Both `preload` and `plugin-manager` run in a host preload context and receive
 * this same host; mounts and exposures are scoped to the activation epoch.
 */
export interface PluginMainWorldHost {
  mount(route: string, impl: Record<string, unknown>): { dispose(): void };
  /**
   * Define `window[name]` in the renderer main world. The value follows
   * contextBridge rules (functions proxied, data copied); the host removes the
   * global when the plugin's activation epoch ends.
   */
  expose(name: string, api: unknown): { dispose(): void };
}

/** Runtime handed to a plugin entry that runs in a host preload context. */
export interface PreloadRealmRuntime {
  /** The generated interface registry for the realm. */
  registry: Registry;
  /** The realm's plugin-contributed exports, keyed by plugin id. */
  plugins: PluginRegistry;
  /** Publishes APIs and globals to this window's renderer main world. */
  mainWorld: PluginMainWorldHost;
}

/** Named exports a plugin entry running in a host preload context provides. */
export interface PreloadRealmModule {
  activate(runtime: PreloadRealmRuntime): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
