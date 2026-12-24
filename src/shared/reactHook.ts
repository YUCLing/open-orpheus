/**
 * Renderer main-world React hook framework.
 *
 * The preload always installs a React DevTools-compatible shim and the public
 * `window.OpenOrpheus.ReactHook` API before page scripts run. Consumers run in
 * the renderer itself and register through that API; the framework never
 * transports function source or arguments from the main process.
 */

/** Whether `url` is a page served by the application's own `orpheus://orpheus` host. */
export function isOrpheusPageUrl(url: string | URL): boolean {
  try {
    const parsed = typeof url === "string" ? new URL(url) : url;
    return parsed.protocol === "orpheus:" && parsed.hostname === "orpheus";
  } catch {
    return false;
  }
}

/** Minimal React Fiber node shape used by the shared main-world helpers. */
export interface ReactFiberNode {
  readonly child: ReactFiberNode | null;
  readonly sibling: ReactFiberNode | null;
  readonly memoizedProps?: unknown;
  readonly stateNode?: unknown;
}

export interface ReactFiberSearchOptions {
  /** Maximum number of nodes visited (default 50,000). */
  readonly budget?: number;
}

export interface ReactFiberWaitOptions extends ReactFiberSearchOptions {
  /** Time between discovery attempts in milliseconds (default 250). */
  readonly intervalMs?: number;
  /** Give up after this many milliseconds (default 30,000). */
  readonly timeoutMs?: number;
  /** Called once when the deadline expires without a match. */
  readonly onTimeout?: () => void;
}

/** Main-world React tree helpers available to every consumer setup. */
export interface ReactFiberRuntime {
  /** Find the current Fiber root mounted under a container node. */
  rootFiberOf(node: unknown): ReactFiberNode | undefined;
  /** Depth-first search from `root`, stopping at the first defined visitor result. */
  findFiber<T>(
    root: ReactFiberNode,
    visit: (fiber: ReactFiberNode) => T | undefined,
    options?: ReactFiberSearchOptions
  ): T | undefined;
  /**
   * Poll `root()`/`findFiber()` until `visit` returns a value, the deadline
   * expires, or the returned cancel function is called.
   */
  waitForFiber<T>(
    root: () => ReactFiberNode | undefined,
    visit: (fiber: ReactFiberNode) => T | undefined,
    onFound: (value: T) => void,
    options?: ReactFiberWaitOptions
  ): () => void;
}

export interface ReactHookRenderer {
  readonly id: number;
  readonly renderer: unknown;
}

export interface ReactHookCommit {
  readonly rendererId: number;
  readonly root: unknown;
  readonly priorityLevel?: number;
  readonly didError?: boolean;
}

export interface ReactHookUnmount {
  readonly rendererId: number;
  readonly fiber: ReactFiberNode;
}

/** Consumer-facing view of the framework-owned React hook shim. */
export interface ReactHookShim {
  /** All React renderers that injected themselves into the shim. */
  getRenderers(): ReadonlyArray<ReactHookRenderer>;
  /** Retained Fiber roots for one renderer. */
  getFiberRoots(rendererId: number): ReadonlySet<unknown>;
  /** Subscribe to React commits; returns an idempotent unsubscribe function. */
  onCommit(listener: (commit: ReactHookCommit) => void): () => void;
  /** Subscribe to component unmounts; returns an idempotent unsubscribe function. */
  onUnmount(listener: (unmount: ReactHookUnmount) => void): () => void;
  /** Subscribe to renderer injections; returns an idempotent unsubscribe function. */
  onRenderer(listener: (renderer: ReactHookRenderer) => void): () => void;
  /**
   * Run the stock React DevTools backend under this shim with a per-consumer
   * facade window. The returned cleanup is idempotent.
   */
  attachDevtoolsBackend(source: string, options: ReactHookDevtoolsOptions): () => void;
}

/** Context passed to a consumer's setup function in the page main world. */
export interface ReactHookContext {
  readonly react: ReactFiberRuntime;
  readonly shim: ReactHookShim;
}

/** Setup runs synchronously inside the renderer and may return a cleanup function. */
export type ReactHookSetup = (context: ReactHookContext) => void | (() => void);

export interface ReactHookRegisterOptions {
  /** Optional stable id for logs and duplicate detection. */
  readonly id?: string;
}

export interface ReactHookHandle {
  /** Auto-generated unless the registration supplied an id. */
  readonly id: string;
  /** Run cleanups, remove subscriptions, and unregister this consumer. */
  dispose(): void;
}

export interface ReactHookDevtoolsOptions {
  readonly host: string;
  readonly port: number;
}

export interface ReactHookApi {
  /** Register a consumer and return its handle. */
  register(setup: ReactHookSetup, options?: ReactHookRegisterOptions): ReactHookHandle;
  /** Dispose a consumer by id. Returns whether a consumer was found. */
  unregister(id: string): boolean;
}

/** The global namespace the preload exposes to page scripts. */
export interface OpenOrpheusGlobal {
  readonly ReactHook: ReactHookApi;
}

declare global {
  interface Window {
    readonly OpenOrpheus: OpenOrpheusGlobal;
  }
}
