/**
 * An API as seen by renderer code after crossing the bridge.
 *
 * Methods are asynchronous; nested namespaces stay nested. This is the client
 * shape for an API published with `runtime.mainWorld.mount(route, api)`.
 */
export type BridgeEndpoint<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : T[K] extends object
      ? BridgeEndpoint<T[K]>
      : T[K];
};

/** Host-provided typed client for plugin main-world APIs. */
export interface PluginBridge {
  connect<T>(route: string): BridgeEndpoint<T>;
}

/** Everything a plugin's configuration module is handed when it mounts. */
export interface ConfigurationContext {
  readonly pluginId: string;
  /** `assets://` base URL for this plugin's assets, for resolving relative resources. */
  readonly assetsBaseUrl: string;
  /** Aborted when the host closes or invalidates this mount. */
  readonly signal: AbortSignal;
  /**
   * Typed client for APIs the plugin published with `runtime.mainWorld.mount`.
   * The host owns the transport, so config modules never touch `window` keys.
   */
  readonly bridge: PluginBridge;
}

/** Cleanup returned by `mount()`, if the plugin needs one. */
export type ConfigurationUnmount = () => void | Promise<void>;

/**
 * The named exports a plugin's configuration entry must provide.
 *
 * Entries are browser ESM modules served from the plugin's `assets/`
 * directory. The host imports, mounts, and unmounts them. Module top-level
 * code must only define exports: ESM evaluation cannot be undone when the host
 * invalidates an attempt, so lifecycle work belongs in `mount()`.
 */
export interface ConfigurationModule {
  mount(
    root: HTMLDivElement,
    context: ConfigurationContext
  ): void | ConfigurationUnmount | Promise<void | ConfigurationUnmount>;
}
