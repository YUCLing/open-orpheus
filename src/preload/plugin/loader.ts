import type { PluginDesiredState } from "@shared/contracts/plugin-manager-api";
import {
  LifecycleStateKind,
  RealmLifecycle,
  type LifecycleSnapshot,
} from "@shared/plugin/lifecycle";
import {
  createPluginRegistry,
  type MutablePluginRegistry,
  type PluginRegistrySource,
  type Registry,
} from "@shared/plugin/registry";
import { toError } from "@shared/util/error";

import type {
  PluginMainWorldHost,
  PluginModule,
  PluginRuntime,
} from "@shared/plugin/realms/preload/index";

/** Only Electron is available to an evaluated preload bundle. */
export type PreloadRequire = (id: string) => unknown;

const unavailableRequire: PreloadRequire = (id) => {
  throw new Error(`No preload require is available for "${id}"`);
};

export function evaluatePreloadModule(
  source: string,
  id: string,
  requireModule: PreloadRequire = unavailableRequire
): unknown {
  const module = { exports: {} as Record<string, unknown> };
  // Preload plugins are trusted CJS bundles evaluated in the preload context;
  // this is the loader, not an eval of renderer-controlled input.
  // Electron provides `process` and `global` as parameters of this preload
  // module, not as globals. `new Function` only resolves globals, so plugin
  // bundles receive both through the factory parameters below (`global` is
  // bound to `globalThis`).
  // oxlint-disable-next-line typescript/no-implied-eval
  const factory = new Function(
    "module",
    "exports",
    "require",
    "process",
    "global",
    `${source}\n//# sourceURL=open-orpheus-plugin://${id}/preload.cjs`
  ) as (
    module: { exports: Record<string, unknown> },
    exports: Record<string, unknown>,
    require: PreloadRequire,
    process: NodeJS.Process,
    global: typeof globalThis
  ) => void;

  factory(module, module.exports, requireModule, process, globalThis);
  return module.exports;
}

export interface PreloadPluginLoaderOptions {
  /** Plugin id → CJS bundle source. */
  sources: ReadonlyMap<string, string>;
  registry: Registry;
  /** Injectable for tests. Defaults to evaluating the source in this context. */
  evaluate?: (source: string, id: string) => unknown;
  /** Injectable for tests; defaults to the restricted Electron-only require. */
  requireModule?: PreloadRequire;
  /** Report per-plugin lifecycle snapshots back to the main process. */
  onStatus?: (id: string, snapshot: LifecycleSnapshot<PluginModule>) => void;
  /**
   * Runs before a plugin module's `deactivate()`. The plugin-manager realm uses
   * this to tear down renderer configuration UI while its preload APIs are
   * still alive.
   */
  beforeDeactivate?: (id: string, desired: PluginDesiredState) => void | Promise<void>;
  /** Soft per-plugin activation and cleanup deadline. */
  activationTimeoutMs?: number;
  /**
   * Host that publishes plugin main-world APIs. `installPreloadPlugins`
   * supplies a lazily created one; direct loader users must provide their own
   * or `mainWorld.mount` throws.
   */
  mainWorld?: PluginMainWorldHost;
}

export enum PreloadPluginStatus {
  Pending = "pending",
  Active = "active",
  Failed = "failed",
}

export interface PreloadPluginRecord {
  id: string;
  lifecycle: RealmLifecycle<PluginModule>;
  readonly status: PreloadPluginStatus;
  readonly module: PluginModule | undefined;
  readonly error: unknown;
  readonly snapshot: LifecycleSnapshot<PluginModule>;
}

/**
 * Evaluates and activates preload-realm plugin bundles.
 *
 * The bundle is evaluated in the host preload context, so it can use the
 * sandboxed `electron` require and the host's `contextBridge`/`ipcRenderer`.
 * One `RealmLifecycle` per plugin owns desired state, activation, timeout,
 * cleanup and status reporting.
 */
export class PreloadPluginLoader {
  private readonly records: PreloadPluginRecord[] = [];
  private readonly recordsById = new Map<string, PreloadPluginRecord>();
  private readonly runtimeBase: { registry: Registry };
  private readonly pluginRegistry: MutablePluginRegistry;
  private readonly evaluate: (source: string, id: string) => unknown;
  private readonly sourceProviders = new Map<string, () => Promise<string | null>>();
  private readonly registrySourceMap = new Map<string, PluginRegistrySource>();
  /** One evaluation per module epoch, shared by lifecycle and dependency loads. */
  private readonly moduleCache = new Map<string, Promise<PluginModule>>();
  /** Records whose late-settling operation must finish before removal. */
  private readonly pendingRemovals = new Set<string>();
  private readonly onStatus?: (id: string, snapshot: LifecycleSnapshot<PluginModule>) => void;
  private readonly beforeDeactivate?: (
    id: string,
    desired: PluginDesiredState
  ) => void | Promise<void>;
  private readonly activationTimeoutMs?: number;
  private readonly mainWorld: PluginMainWorldHost;
  /** Main-world mounts owned by one plugin epoch. */
  private readonly mainWorldMounts = new Map<string, Array<{ dispose(): void }>>();

  constructor(options: PreloadPluginLoaderOptions) {
    this.evaluate =
      options.evaluate ??
      ((source: string, id: string) =>
        evaluatePreloadModule(source, id, options.requireModule ?? unavailableRequire));
    this.onStatus = options.onStatus;
    this.beforeDeactivate = options.beforeDeactivate;
    this.activationTimeoutMs = options.activationTimeoutMs;
    this.mainWorld = options.mainWorld ?? {
      mount: () => {
        throw new Error("No main-world bridge host is installed for this realm");
      },
      expose: () => {
        throw new Error("No main-world bridge host is installed for this realm");
      },
    };

    for (const [id, source] of options.sources) {
      this.registerSource(id, async () => source);
    }

    this.pluginRegistry = createPluginRegistry(this.registrySourceMap);
    this.runtimeBase = { registry: options.registry };
  }

  get plugins(): ReadonlyArray<PreloadPluginRecord> {
    return this.records;
  }

  has(id: string): boolean {
    return this.recordsById.has(id);
  }

  /**
   * Register all sources without activating. Call before `activateAll` so a
   * plugin can load another enabled plugin's exports during activation.
   */
  registerAll(sources: ReadonlyMap<string, string>): void {
    for (const [id, source] of sources) {
      this.registerSource(id, async () => source);
    }
  }

  /** Apply desired state to every already-registered plugin. */
  enableAll(revision = 0): void {
    for (const record of this.records) {
      record.lifecycle.applyDesiredState({ enabled: true, revision });
    }
  }

  waitForAll(): Promise<void> {
    return Promise.all(this.records.map((record) => this.waitForDecision(record))).then(() => {});
  }

  async activateAll(revision = 0): Promise<void> {
    this.enableAll(revision);
    await this.waitForAll();
  }

  /** Apply a committed desired state to one plugin. */
  applyDesiredState(id: string, desired: PluginDesiredState): void {
    const record = this.recordsById.get(id);
    if (!record) return;
    if (desired.enabled) this.pendingRemovals.delete(id);
    record.lifecycle.applyDesiredState(desired);
  }

  /** Evaluate and activate one plugin; used for tests and live enables. */
  add(id: string, source: string): Promise<void> {
    this.pendingRemovals.delete(id);
    this.pluginRegistry.forget(id);
    this.moduleCache.delete(id);
    this.registerSource(id, async () => source);
    return this.enableRecord(id, { enabled: true, revision: 1 });
  }

  /** Fetch and activate one plugin. Source fetch is inside its lifecycle. */
  enable(
    id: string,
    getSource: () => Promise<string | null>,
    desired: PluginDesiredState = { enabled: true, revision: 1 }
  ): Promise<void> {
    this.pendingRemovals.delete(id);
    this.pluginRegistry.forget(id);
    this.moduleCache.delete(id);
    this.registerSource(id, getSource);
    return this.enableRecord(id, desired);
  }

  /**
   * Register a source and apply desired state without waiting for activation.
   * Used to publish every pending enable before any plugin can depend on it.
   */
  start(id: string, getSource: () => Promise<string | null>, desired: PluginDesiredState): void {
    this.pendingRemovals.delete(id);
    this.pluginRegistry.forget(id);
    this.moduleCache.delete(id);
    this.registerSource(id, getSource);
    this.recordsById.get(id)?.lifecycle.applyDesiredState(desired);
  }

  /**
   * The current snapshot once this plugin's lifecycle has reached a decision
   * (running, failed, hung, abandoned, or stopped while disabled), or `null`
   * when the plugin is not registered.
   */
  async waitForSnapshot(id: string): Promise<LifecycleSnapshot<PluginModule> | null> {
    const record = this.recordsById.get(id);
    if (!record) return null;
    await this.waitForDecision(record);
    return record.snapshot;
  }

  /** Retry one plugin's failed lifecycle, if it is still enabled. */
  retry(id: string): void {
    const record = this.recordsById.get(id);
    if (!record || !record.lifecycle.desiredState.enabled) return;
    this.pluginRegistry.forget(id);
    record.lifecycle.retry();
  }

  /** Deactivate and forget one plugin; used for live disables. */
  async remove(
    id: string,
    desired: PluginDesiredState = { enabled: false, revision: 1 }
  ): Promise<void> {
    const record = this.recordsById.get(id);
    if (!record) return;

    // Drop the exports cache now. A re-enable can return early below, but the
    // new instance must never be shadowed by the old module.
    this.pluginRegistry.forget(id);
    this.moduleCache.delete(id);
    record.lifecycle.applyDesiredState(desired);
    await this.waitForSettled(record);

    // A re-enable may have happened while cleanup was running. The latest
    // intent wins; do not delete the record/source/loader it now owns.
    const latest = record.lifecycle.snapshot;
    if (latest.desired.enabled) return;

    if (latest.state.kind === LifecycleStateKind.Stopped) {
      this.dropRecord(id);
      return;
    }

    // A retained module means cleanup failed or is still running; a hung state
    // may still be executing. Removing the record now would let a re-enable
    // start a second instance, but leaving it unmarked keeps the captured
    // source forever. Mark it so it is dropped once the lifecycle truly stops.
    if (latest.module || latest.state.kind === LifecycleStateKind.Hung) {
      this.pendingRemovals.add(id);
    }
  }

  async deactivateAll(): Promise<void> {
    const records = [...this.records].reverse();
    await Promise.all(
      records.map(async (record) => {
        this.pluginRegistry.forget(record.id);
        this.moduleCache.delete(record.id);
        try {
          const result = await record.lifecycle.dispose(2000);
          if (result.status !== "stopped") {
            LOGGER.warn(
              { pluginId: record.id, status: result.status },
              "Preload plugin shutdown cleanup did not complete cleanly"
            );
          }
        } catch (error) {
          LOGGER.error(
            { pluginId: record.id, err: toError(error) },
            "Preload plugin shutdown cleanup failed"
          );
        }
      })
    );
  }

  private runtimeFor(id: string): PluginRuntime {
    return {
      registry: this.runtimeBase.registry,
      plugins: this.pluginRegistry.forPlugin(id),
      mainWorld: {
        mount: (route, impl) => this.mountMainWorld(id, route, impl),
        expose: (name, api) => this.exposeMainWorld(id, name, api),
      },
    };
  }

  /**
   * Publish a plain-object API from a plugin realm into the main world.
   *
   * Handlers are adapted to the hub's context-first signature, so plugins keep
   * writing ordinary methods; the route is disposed with the plugin epoch.
   */
  private mountMainWorld(
    id: string,
    route: string,
    impl: Record<string, unknown>
  ): { dispose(): void } {
    return this.trackMainWorld(
      id,
      this.mainWorld.mount(route, adaptMainWorldHandlers(impl) as never)
    );
  }

  private exposeMainWorld(id: string, name: string, api: unknown): { dispose(): void } {
    return this.trackMainWorld(id, this.mainWorld.expose(name, api));
  }

  private trackMainWorld(id: string, handle: { dispose(): void }): { dispose(): void } {
    const handles = this.mainWorldMounts.get(id) ?? [];
    handles.push(handle);
    this.mainWorldMounts.set(id, handles);

    return {
      dispose: () => {
        handle.dispose();
        const current = this.mainWorldMounts.get(id);
        if (!current) return;
        const index = current.indexOf(handle);
        if (index !== -1) current.splice(index, 1);
      },
    };
  }

  /**
   * Dispose main-world mounts/exposures, continuing past individual failures.
   *
   * Failed handles stay registered for a cleanup retry; the aggregate error
   * makes the lifecycle keep the module instead of declaring a clean stop.
   */
  private disposeMainWorld(id: string): void {
    const handles = this.mainWorldMounts.get(id);
    if (!handles) return;

    // Iterate over a snapshot and leave the registry in place until every
    // handle has been attempted; successful disposals may splice the live list.
    const snapshot = handles.slice();
    const failed: Array<{ dispose(): void }> = [];
    const errors: unknown[] = [];
    for (const handle of snapshot) {
      try {
        handle.dispose();
      } catch (error) {
        failed.push(handle);
        errors.push(error);
        LOGGER.error({ pluginId: id, err: toError(error) }, "Main-world cleanup failed");
      }
    }

    if (failed.length > 0) {
      this.mainWorldMounts.set(id, failed);
      throw new AggregateError(errors, `Failed to dispose ${failed.length} main-world handle(s)`);
    }
    this.mainWorldMounts.delete(id);
  }

  private loadPluginModule(id: string): Promise<PluginModule> {
    const record = this.recordsById.get(id);
    if (!record) return Promise.reject(new Error(`Unknown plugin "${id}"`));
    if (!record.lifecycle.desiredState.enabled) {
      return Promise.reject(new Error(`Plugin "${id}" is not enabled`));
    }

    // The lifecycle and cross-plugin `load()` share this evaluation. Without
    // it, activation and dependency reads execute the CJS source twice and
    // produce two different module instances.
    const cached = this.moduleCache.get(id);
    if (cached) return cached;

    const pending = (async () => {
      const provider = this.sourceProviders.get(id);
      if (!provider) throw new Error(`Plugin "${id}" has no source`);
      const source = await provider();
      if (source === null) throw new Error(`Plugin "${id}" source is unavailable`);
      return toPluginModule(this.evaluate(source, id), id);
    })();

    this.moduleCache.set(id, pending);
    void pending.catch(() => {
      if (this.moduleCache.get(id) === pending) this.moduleCache.delete(id);
    });
    return pending;
  }

  private dropRecord(id: string): void {
    const record = this.recordsById.get(id);
    if (!record) return;

    const index = this.records.indexOf(record);
    if (index !== -1) this.records.splice(index, 1);
    this.recordsById.delete(id);
    this.sourceProviders.delete(id);
    this.registrySourceMap.delete(id);
    this.moduleCache.delete(id);
    this.pendingRemovals.delete(id);
    try {
      this.disposeMainWorld(id);
    } catch (error) {
      // The record is gone, so there is no retry path; do not keep handles
      // that would conflict with a later plugin using the same id.
      this.mainWorldMounts.delete(id);
      LOGGER.error({ pluginId: id, err: toError(error) }, "Plugin removal cleanup failed");
    }
    this.pluginRegistry.forget(id);
  }

  /**
   * Shared by lifecycle activation and `runtime.plugins.load()`.
   *
   * Prefer the module the lifecycle is actually using. The evaluation cache
   * avoids a second CJS execution before that module exists, but the lifecycle
   * instance is authoritative: re-enable, retry and cleanup transitions must
   * never make a dependency observe a different object than the active plugin.
   * Only whether the caller waits for activation differs (`whenActive`).
   */
  private ensureModule(id: string): Promise<PluginModule> {
    const record = this.recordsById.get(id);
    if (!record) return Promise.reject(new Error(`Unknown plugin "${id}"`));
    if (!record.lifecycle.desiredState.enabled) {
      return Promise.reject(new Error(`Plugin "${id}" is not enabled`));
    }

    // Only the running attempt is authoritative. During cleanup the lifecycle
    // still holds the old module, but a re-enable has already opened a new
    // evaluation epoch; handing out the old instance there would leak it.
    const snapshot = record.lifecycle.snapshot;
    if (snapshot.state.kind === LifecycleStateKind.Running && snapshot.module) {
      return Promise.resolve(snapshot.module);
    }

    return this.loadPluginModule(id);
  }

  private async whenActive(id: string): Promise<PluginModule> {
    const record = this.recordsById.get(id);
    if (!record) throw new Error(`Unknown plugin "${id}"`);
    if (!record.lifecycle.desiredState.enabled) {
      throw new Error(`Plugin "${id}" is not enabled`);
    }
    const snapshot = await record.lifecycle.waitFor(
      (current) =>
        current.state.kind === LifecycleStateKind.Running ||
        current.state.kind === LifecycleStateKind.Failed ||
        current.state.kind === LifecycleStateKind.Hung ||
        current.state.kind === LifecycleStateKind.Abandoned ||
        !current.desired.enabled
    );
    if (snapshot.state.kind !== LifecycleStateKind.Running || !snapshot.module) {
      throw new Error(`Plugin "${id}" is not active`);
    }
    return snapshot.module;
  }

  private enableRecord(id: string, desired: PluginDesiredState): Promise<void> {
    const record = this.recordsById.get(id);
    if (!record) return Promise.reject(new Error(`Unknown plugin "${id}"`));
    record.lifecycle.applyDesiredState(desired);
    return this.waitForDecision(record);
  }

  private registerSource(id: string, provider: () => Promise<string | null>): void {
    this.sourceProviders.set(id, provider);
    if (this.recordsById.has(id)) return;

    const lifecycle = new RealmLifecycle<PluginModule>({
      timeoutMs: this.activationTimeoutMs,
      adapter: {
        load: () => this.ensureModule(id),
        activate: (module) => module.activate(this.runtimeFor(id)),
        deactivate: async (module) => {
          // Use the revision of the epoch being cleaned up, not the latest
          // desired state: a re-enable can arrive while cleanup is running.
          const snapshot = this.recordsById.get(id)?.lifecycle.snapshot;
          const desired: PluginDesiredState = snapshot
            ? { enabled: snapshot.desired.enabled, revision: snapshot.state.desiredRevision }
            : { enabled: false, revision: 0 };
          await this.beforeDeactivate?.(id, desired);
          await module.deactivate?.();
          this.disposeMainWorld(id);
        },
      },
      onChange: (snapshot) => {
        if (snapshot.state.kind === LifecycleStateKind.Failed) {
          LOGGER.error(
            {
              pluginId: id,
              stage: snapshot.state.stage,
              err: toError(snapshot.state.error),
            },
            "Preload plugin lifecycle failed"
          );
        }
        this.onStatus?.(id, snapshot);

        if (
          snapshot.state.kind === LifecycleStateKind.Stopped &&
          !snapshot.desired.enabled &&
          this.pendingRemovals.delete(id)
        ) {
          this.dropRecord(id);
        }
      },
    });

    const record: PreloadPluginRecord = {
      id,
      lifecycle,
      get status() {
        return toPreloadStatus(lifecycle);
      },
      get module() {
        return lifecycle.loadedModule;
      },
      get error() {
        return lifecycle.snapshot.error;
      },
      get snapshot() {
        return lifecycle.snapshot;
      },
    };
    this.records.push(record);
    this.recordsById.set(id, record);
    this.registrySourceMap.set(id, {
      load: () => this.ensureModule(id),
      whenActive: () => this.whenActive(id),
      isReady: () => lifecycle.snapshot.state.kind === LifecycleStateKind.Running,
    });
  }

  private async waitForDecision(record: PreloadPluginRecord): Promise<void> {
    await record.lifecycle.waitFor(
      (snapshot) =>
        snapshot.state.kind === LifecycleStateKind.Running ||
        snapshot.state.kind === LifecycleStateKind.Failed ||
        snapshot.state.kind === LifecycleStateKind.Hung ||
        snapshot.state.kind === LifecycleStateKind.Abandoned ||
        (snapshot.state.kind === LifecycleStateKind.Stopped && !snapshot.desired.enabled)
    );
  }

  private async waitForSettled(record: PreloadPluginRecord): Promise<void> {
    await record.lifecycle.waitFor(
      (snapshot) =>
        snapshot.state.kind === LifecycleStateKind.Stopped ||
        snapshot.state.kind === LifecycleStateKind.Failed ||
        snapshot.state.kind === LifecycleStateKind.Hung ||
        snapshot.state.kind === LifecycleStateKind.Abandoned ||
        snapshot.state.kind === LifecycleStateKind.Disposed
    );
  }
}

function toPreloadStatus(lifecycle: RealmLifecycle<PluginModule>): PreloadPluginStatus {
  const snapshot = lifecycle.snapshot;
  switch (snapshot.state.kind) {
    case LifecycleStateKind.Running:
      return PreloadPluginStatus.Active;
    case LifecycleStateKind.Failed:
    case LifecycleStateKind.Hung:
    case LifecycleStateKind.Abandoned:
      return PreloadPluginStatus.Failed;
    default:
      return PreloadPluginStatus.Pending;
  }
}

function toPluginModule(imported: unknown, id: string): PluginModule {
  if (imported === null || typeof imported !== "object") {
    throw new Error(`Plugin ${id} did not export a preload module object`);
  }
  const candidate = imported as Partial<PluginModule>;
  if (typeof candidate.activate !== "function") {
    throw new Error(`Plugin ${id} does not export an activate() function in its preload realm`);
  }
  if (candidate.deactivate !== undefined && typeof candidate.deactivate !== "function") {
    throw new Error(`Plugin ${id} exports a non-function deactivate in its preload realm`);
  }
  return candidate as PluginModule;
}

function adaptMainWorldHandlers(impl: Record<string, unknown>): Record<string, unknown> {
  const adapted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(impl)) {
    if (typeof value === "function") {
      adapted[key] = (_ctx: unknown, ...args: unknown[]) =>
        (value as (...args: unknown[]) => unknown)(...args);
      continue;
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      adapted[key] = adaptMainWorldHandlers(value as Record<string, unknown>);
    }
  }
  return adapted;
}
