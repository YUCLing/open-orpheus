import type {
  ReactFiberNode,
  ReactFiberRuntime,
  ReactFiberWaitOptions,
  ReactHookCommit,
  ReactHookContext,
  ReactHookDevtoolsOptions,
  ReactHookHandle,
  ReactHookRenderer,
  ReactHookShim,
  ReactHookUnmount,
} from "@shared/reactHook";

interface RendererRecord {
  id: number;
  renderer: unknown;
}

interface BackendModule {
  initialize(): void;
  connectToDevTools(options: { host: string; port: number }): void;
}

interface BackendHook {
  inject(renderer: unknown): number;
  getFiberRoots(rendererId: number): Set<unknown>;
  onCommitFiberRoot(
    rendererId: number,
    root: unknown,
    priorityLevel?: number,
    didError?: boolean
  ): void;
  onCommitFiberUnmount(rendererId: number, fiber: unknown): void;
  onPostCommitFiberRoot?(rendererId: number, root: unknown): void;
  setStrictMode?(rendererId: number, isStrictMode: boolean): void;
  emit(event: string, data?: unknown): void;
}

interface BackendAdapter {
  active: boolean;
  rendererIds: Map<number, number>;
  hook: BackendHook;
  inject(renderer: unknown): number;
  restore(): void;
}

interface ConsumerRecord {
  id: string;
  dispose(): void;
}

/**
 * Install the renderer main-world React hook shim and public API.
 *
 * Runs through `contextBridge.executeInMainWorld` before page scripts, so it
 * must stay completely self-contained: no imports, no module state, no
 * closure over preload values.
 */
export function installReactHookRuntimeInMainWorld(): void {
  const targetWindow = window as unknown as Record<string, unknown>;
  const existingNamespace = targetWindow.OpenOrpheus;
  if (
    existingNamespace !== null &&
    typeof existingNamespace === "object" &&
    typeof (existingNamespace as { ReactHook?: { register?: unknown } }).ReactHook?.register ===
      "function"
  ) {
    return;
  }

  const renderers = new Map<number, RendererRecord>();
  const roots = new Map<number, Set<unknown>>();
  const adapters: BackendAdapter[] = [];
  const hookRenderers = new Map<number, unknown>();
  const hookRendererInterfaces = new Map<number, unknown>();
  const hookBackends = new Map<number, unknown>();
  const hookListeners: Record<string, Array<(data?: unknown) => void>> = Object.create(null);
  const commitListeners = new Set<(commit: ReactHookCommit) => void>();
  const unmountListeners = new Set<(unmount: ReactHookUnmount) => void>();
  const rendererListeners = new Set<(renderer: ReactHookRenderer) => void>();
  const consumers = new Map<string, ConsumerRecord>();
  const reservedIds = new Set<string>();
  let nextRendererId = 0;
  let nextConsumerId = 0;

  const reportListenerError = (kind: string, error: unknown): void => {
    console.error(`[open-orpheus:react-hook] ${kind} listener failed`, error);
  };

  const addListener = (
    listeners: Record<string, Array<(data?: unknown) => void>>,
    event: string,
    listener: (data?: unknown) => void
  ): void => {
    if (typeof listener !== "function") return;
    const current = listeners[event];
    if (current === undefined) listeners[event] = [listener];
    else current.push(listener);
  };

  const removeListener = (
    listeners: Record<string, Array<(data?: unknown) => void>>,
    event: string,
    listener: (data?: unknown) => void
  ): void => {
    const current = listeners[event];
    if (current === undefined) return;
    const index = current.indexOf(listener);
    if (index !== -1) current.splice(index, 1);
    if (current.length === 0) delete listeners[event];
  };

  const emitHook = (event: string, data?: unknown): void => {
    const listeners = hookListeners[event];
    if (listeners === undefined) return;
    for (const listener of listeners) {
      try {
        listener(data);
      } catch (error) {
        reportListenerError(`Hook event "${event}"`, error);
      }
    }
  };

  const addScopedListener = <T>(
    listeners: Set<(value: T) => void>,
    listener: (value: T) => void,
    kind: string
  ): (() => void) => {
    if (typeof listener !== "function") {
      throw new TypeError(`React hook ${kind} listener must be a function`);
    }
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
    };
  };

  const notifyListeners = <T>(listeners: Set<(value: T) => void>, value: T, kind: string): void => {
    for (const listener of listeners) {
      try {
        listener(value);
      } catch (error) {
        reportListenerError(kind, error);
      }
    }
  };

  const updateRoots = (rendererId: number, root: unknown): void => {
    let mounted = roots.get(rendererId);
    if (mounted === undefined) {
      mounted = new Set();
      roots.set(rendererId, mounted);
    }
    const current =
      root !== null && typeof root === "object"
        ? (root as { current?: { memoizedState?: { element?: unknown } } }).current
        : undefined;
    const unmounting =
      current !== undefined &&
      (current.memoizedState == null || current.memoizedState.element == null);
    if (unmounting) mounted.delete(root);
    else mounted.add(root);
  };

  const inject = (renderer: unknown): number => {
    const id = ++nextRendererId;
    const record: RendererRecord = { id, renderer };
    renderers.set(id, record);
    roots.set(id, new Set());
    hookRenderers.set(id, renderer);

    for (const adapter of adapters) {
      if (!adapter.active) continue;
      try {
        adapter.rendererIds.set(id, adapter.inject(renderer));
      } catch (error) {
        console.error("[open-orpheus:react-hook] React DevTools renderer injection failed", error);
      }
    }

    emitHook("renderer", { id, renderer });
    notifyListeners(rendererListeners, record as ReactHookRenderer, "Renderer");
    return id;
  };

  const getFiberRoots = (rendererId: number): Set<unknown> => {
    let mounted = roots.get(rendererId);
    if (mounted === undefined) {
      mounted = new Set();
      roots.set(rendererId, mounted);
    }
    return mounted;
  };

  const onCommitFiberRoot = (
    rendererId: number,
    root: unknown,
    priorityLevel?: number,
    didError?: boolean
  ): void => {
    updateRoots(rendererId, root);
    for (const adapter of adapters) {
      if (!adapter.active) continue;
      try {
        const backendId = adapter.rendererIds.get(rendererId) ?? rendererId;
        adapter.hook.onCommitFiberRoot(backendId, root, priorityLevel, didError);
      } catch (error) {
        console.error("[open-orpheus:react-hook] React DevTools commit forwarding failed", error);
      }
    }
    notifyListeners(commitListeners, { rendererId, root, priorityLevel, didError }, "Commit");
  };

  const onCommitFiberUnmount = (rendererId: number, fiber: unknown): void => {
    for (const adapter of adapters) {
      if (!adapter.active) continue;
      try {
        const backendId = adapter.rendererIds.get(rendererId) ?? rendererId;
        adapter.hook.onCommitFiberUnmount(backendId, fiber);
      } catch (error) {
        console.error("[open-orpheus:react-hook] React DevTools unmount forwarding failed", error);
      }
    }
    notifyListeners(unmountListeners, { rendererId, fiber: fiber as ReactFiberNode }, "Unmount");
  };

  const onPostCommitFiberRoot = (rendererId: number, root: unknown): void => {
    for (const adapter of adapters) {
      if (!adapter.active) continue;
      try {
        const backendId = adapter.rendererIds.get(rendererId) ?? rendererId;
        adapter.hook.onPostCommitFiberRoot?.(backendId, root);
      } catch (error) {
        console.error(
          "[open-orpheus:react-hook] React DevTools post-commit forwarding failed",
          error
        );
      }
    }
  };

  const setStrictMode = (rendererId: number, isStrictMode: boolean): void => {
    for (const adapter of adapters) {
      if (!adapter.active) continue;
      try {
        const backendId = adapter.rendererIds.get(rendererId) ?? rendererId;
        adapter.hook.setStrictMode?.(backendId, isStrictMode);
      } catch (error) {
        console.error(
          "[open-orpheus:react-hook] React DevTools strict mode forwarding failed",
          error
        );
      }
    }
  };

  const checkDCE = (fn: unknown): void => {
    try {
      const code = Function.prototype.toString.call(fn);
      if (code.indexOf("^_^") > -1) {
        setTimeout(() => {
          throw new Error(
            "React is running in production mode, but dead code elimination has not been applied. " +
              "Read how to correctly configure React for production: " +
              "https://react.dev/link/perf-use-production-build"
          );
        });
      }
    } catch {
      // React ignores checkDCE failures.
    }
  };

  const hook = {
    isDisabled: false,
    supportsFiber: true,
    supportsFlight: true,
    renderers: hookRenderers,
    rendererInterfaces: hookRendererInterfaces,
    backends: hookBackends,
    listeners: hookListeners,
    inject,
    getFiberRoots,
    onCommitFiberRoot,
    onCommitFiberUnmount,
    onPostCommitFiberRoot,
    setStrictMode,
    checkDCE,
    on(event: string, listener: (data?: unknown) => void): void {
      addListener(hookListeners, event, listener);
    },
    off(event: string, listener: (data?: unknown) => void): void {
      removeListener(hookListeners, event, listener);
    },
    sub(event: string, listener: (data?: unknown) => void): () => void {
      addListener(hookListeners, event, listener);
      return () => removeListener(hookListeners, event, listener);
    },
    emit(event: string, data?: unknown): void {
      emitHook(event, data);
    },
  };

  try {
    Object.defineProperty(targetWindow, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
      configurable: false,
      enumerable: false,
      get: () => hook,
    });
  } catch (error) {
    console.error("[open-orpheus:react-hook] Failed to install the React DevTools hook", error);
  }

  const rootFiberOf = (node: unknown): ReactFiberNode | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const container = node as Record<string, unknown>;
    const legacyContainer = container._reactRootContainer as
      | { _internalRoot?: { current?: ReactFiberNode } }
      | undefined;
    const legacyRoot = legacyContainer?._internalRoot?.current;
    if (legacyRoot) return legacyRoot;

    let root: unknown;
    for (const key of Object.keys(container)) {
      if (key.startsWith("__reactContainer$")) {
        root = container[key];
        break;
      }
    }
    if (root === undefined || root === null) return undefined;
    const rootRecord = root as { stateNode?: { current?: ReactFiberNode } };
    return rootRecord.stateNode?.current ?? (root as ReactFiberNode);
  };

  const findFiber = <T>(
    root: ReactFiberNode,
    visit: (fiber: ReactFiberNode) => T | undefined,
    options: { budget?: number } = {}
  ): T | undefined => {
    const budget = options.budget ?? 50_000;
    let visited = 0;
    const stack: ReactFiberNode[] = [root];
    while (stack.length > 0) {
      if (visited >= budget) return undefined;
      const fiber = stack.pop()!;
      visited += 1;
      const result = visit(fiber);
      if (result !== undefined) return result;
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return undefined;
  };

  const waitForFiber = <T>(
    root: () => ReactFiberNode | undefined,
    visit: (fiber: ReactFiberNode) => T | undefined,
    onFound: (value: T) => void,
    options: ReactFiberWaitOptions = {}
  ): (() => void) => {
    const intervalMs = options.intervalMs ?? 250;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const attempt = (): void => {
      if (stopped) return;
      let found: T | undefined;
      try {
        const rootFiber = root();
        if (rootFiber) found = findFiber(rootFiber, visit, options);
      } catch (error) {
        console.warn("[open-orpheus:react-hook] Fiber lookup failed", error);
      }
      if (found !== undefined) {
        stop();
        try {
          onFound(found);
        } catch (error) {
          console.error("[open-orpheus:react-hook] Fiber discovery callback failed", error);
        }
        return;
      }
      if (Date.now() >= deadline) {
        stop();
        try {
          options.onTimeout?.();
        } catch (error) {
          console.error("[open-orpheus:react-hook] Fiber discovery timeout callback failed", error);
        }
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        attempt();
      }, intervalMs);
    };

    attempt();
    return stop;
  };

  const react: ReactFiberRuntime = { rootFiberOf, findFiber, waitForFiber };

  const resolveConsumerId = (options: { id?: string } | undefined): string => {
    const provided = options?.id;
    if (provided !== undefined) {
      if (typeof provided !== "string" || provided.trim().length === 0) {
        throw new TypeError("React hook id must be a non-empty string");
      }
      return provided;
    }
    let id: string;
    do {
      id = `open-orpheus.react-hook.${++nextConsumerId}`;
    } while (consumers.has(id) || reservedIds.has(id));
    return id;
  };

  const assertAvailableId = (id: string): void => {
    if (consumers.has(id) || reservedIds.has(id)) {
      throw new Error(`React hook "${id}" is already registered`);
    }
  };

  const disposeScopedSubscriptions = (subscriptions: Set<() => void>, id: string): void => {
    for (const unsubscribe of subscriptions) {
      subscriptions.delete(unsubscribe);
      try {
        unsubscribe();
      } catch (error) {
        console.error(`[open-orpheus:react-hook] Subscription cleanup for "${id}" failed`, error);
      }
    }
  };

  const register = (
    setup: (context: ReactHookContext) => void | (() => void),
    options?: { id?: string }
  ): ReactHookHandle => {
    if (typeof setup !== "function") {
      throw new TypeError("React hook setup must be a function");
    }
    const id = resolveConsumerId(options);
    assertAvailableId(id);
    reservedIds.add(id);

    const subscriptions = new Set<() => void>();
    const track = (unsubscribe: () => void): (() => void) => {
      let active = true;
      const wrapped = (): void => {
        if (!active) return;
        active = false;
        subscriptions.delete(wrapped);
        unsubscribe();
      };
      subscriptions.add(wrapped);
      return wrapped;
    };

    const scopedShim: ReactHookShim = {
      getRenderers: () => shimApi.getRenderers(),
      getFiberRoots: (rendererId) => shimApi.getFiberRoots(rendererId),
      onCommit: (listener) => track(shimApi.onCommit(listener)),
      onUnmount: (listener) => track(shimApi.onUnmount(listener)),
      onRenderer: (listener) => track(shimApi.onRenderer(listener)),
      attachDevtoolsBackend: (source, backendOptions) =>
        track(shimApi.attachDevtoolsBackend(source, backendOptions)),
    };

    let cleanup: (() => void) | undefined;
    try {
      const result = setup({ react, shim: scopedShim });
      if (typeof result === "function") cleanup = result;
    } catch (error) {
      reservedIds.delete(id);
      console.error(`[open-orpheus:react-hook] Setup for "${id}" failed`, error);
      disposeScopedSubscriptions(subscriptions, id);
      const failed: ReactHookHandle = {
        id,
        dispose: () => {},
      };
      return failed;
    }
    reservedIds.delete(id);

    let cleanedUp = false;
    const record: ConsumerRecord = {
      id,
      dispose: () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (cleanup !== undefined) {
          try {
            cleanup();
          } catch (error) {
            console.error(`[open-orpheus:react-hook] Cleanup for "${id}" failed`, error);
          }
        }
        disposeScopedSubscriptions(subscriptions, id);
      },
    };
    consumers.set(id, record);

    let disposed = false;
    const handle: ReactHookHandle = {
      id,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (consumers.get(id) === record) consumers.delete(id);
        record.dispose();
      },
    };
    return handle;
  };

  const validateDevtoolsOptions = (
    source: unknown,
    options: unknown
  ): { source: string; host: string; port: number } => {
    if (typeof source !== "string" || source.length === 0) {
      throw new TypeError("React DevTools backend source must be a non-empty string");
    }
    if (options === null || typeof options !== "object") {
      throw new TypeError("React DevTools backend options must be an object");
    }
    const { host, port } = options as { host?: unknown; port?: unknown };
    if (typeof host !== "string" || host.length === 0) {
      throw new TypeError("React DevTools backend host must be a non-empty string");
    }
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TypeError("React DevTools backend port must be an integer in 1..65535");
    }
    return { source, host, port };
  };

  const attachDevtoolsBackend = (
    source: string,
    options: ReactHookDevtoolsOptions
  ): (() => void) => {
    const validated = validateDevtoolsOptions(source, options);
    if (adapters.length > 0) {
      throw new Error("A React DevTools backend is already attached");
    }
    const realWindow = window as unknown as Record<string, unknown>;
    const nativeConsole = console;
    const nativeSetTimeout = window.setTimeout.bind(window) as (
      handler: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => number;
    const nativeClearTimeout = window.clearTimeout.bind(window) as (id: number) => void;
    const nativeRequestAnimationFrame = window.requestAnimationFrame.bind(window) as (
      callback: FrameRequestCallback
    ) => number;
    const nativeCancelAnimationFrame = window.cancelAnimationFrame.bind(window) as (
      id: number
    ) => void;
    const nativeQueueMicrotask = window.queueMicrotask.bind(window) as (
      callback: VoidFunction
    ) => void;
    const targetConsole = console as unknown as Record<PropertyKey, unknown>;
    const consoleMethods = [
      "error",
      "trace",
      "warn",
      "log",
      "group",
      "groupCollapsed",
      "info",
    ] as const;
    const consoleBefore = new Map<string, unknown>();
    for (const method of consoleMethods) {
      const original = targetConsole[method];
      if (typeof original === "function") consoleBefore.set(method, original);
    }
    const restoreConsole = (): void => {
      for (const method of consoleMethods) {
        const original = consoleBefore.get(method);
        if (original !== undefined) targetConsole[method] = original;
      }
    };
    const realWebSocket = realWindow.WebSocket;
    const pendingTimers = new Set<number>();
    const pendingFrames = new Map<number, FrameRequestCallback>();
    const sockets = new Set<{ close(): void }>();
    let stopped = false;

    const facadeTarget: Record<string, unknown> = {};
    if (typeof realWebSocket === "function") {
      const WebSocketConstructor = realWebSocket as new (
        url: string,
        protocols?: string | string[]
      ) => { close(): void };
      const WebSocketFacade = function (
        this: unknown,
        url: string,
        protocols?: string | string[]
      ): { close(): void } {
        const socket =
          protocols === undefined
            ? new WebSocketConstructor(url)
            : new WebSocketConstructor(url, protocols);
        const socketRecord = socket as unknown as Record<PropertyKey, unknown>;
        let socketProxy: { close(): void };
        const forget = (): void => {
          sockets.delete(socketProxy);
        };
        socketProxy = new Proxy(socketRecord, {
          get(target, property) {
            if (property === "close") {
              return (...args: unknown[]): unknown => {
                forget();
                return (target.close as (...args: unknown[]) => unknown).apply(target, args);
              };
            }
            const value = Reflect.get(target, property, target);
            if (typeof value === "function") return value.bind(target);
            return value;
          },
          set(target, property, value) {
            if (property === "onclose" || property === "onerror") {
              const wrapped =
                typeof value === "function"
                  ? function (this: unknown, ...args: unknown[]): unknown {
                      forget();
                      return (value as (...args: unknown[]) => unknown).apply(this, args);
                    }
                  : value;
              return Reflect.set(target, property, wrapped, target);
            }
            return Reflect.set(target, property, value, target);
          },
        }) as unknown as { close(): void };
        sockets.add(socketProxy);
        return socketProxy;
      };
      Object.setPrototypeOf(WebSocketFacade, WebSocketConstructor);
      facadeTarget.WebSocket = WebSocketFacade;
    }

    let facadeWindow: Record<string, unknown>;
    facadeWindow = new Proxy(facadeTarget, {
      get(target, property) {
        if (property === "hasOwnProperty") {
          return (key: PropertyKey) => Object.prototype.hasOwnProperty.call(facadeWindow, key);
        }
        if (property === "__REACT_DEVTOOLS_GLOBAL_HOOK__" || property in target) {
          return Reflect.get(target, property, target);
        }
        if (property in realWindow) {
          const value = Reflect.get(realWindow, property, realWindow);
          if (typeof value === "function") return value.bind(realWindow);
          return value;
        }
        return undefined;
      },
      set(target, property, value) {
        if (property === "__REACT_DEVTOOLS_GLOBAL_HOOK__" || property === "ReactDevToolsBackend") {
          Reflect.set(target, property, value, target);
          return true;
        }
        // Page globals such as `$r` (set by DevTools inspection) must reach
        // the real window; other backend state stays on the facade.
        return Reflect.set(realWindow, property, value, realWindow);
      },
      defineProperty(target, property, descriptor) {
        return Reflect.defineProperty(target, property, descriptor);
      },
      getOwnPropertyDescriptor(target, property) {
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      has(target, property) {
        if (property === "__REACT_DEVTOOLS_GLOBAL_HOOK__") return property in target;
        return property in target || property in realWindow;
      },
    });

    const setTimeoutWrapper = (
      handler: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ): number => {
      if (stopped) return 0;
      let timer: number | undefined;
      timer = nativeSetTimeout(() => {
        if (timer !== undefined) pendingTimers.delete(timer);
        if (stopped) return;
        handler(...args);
      }, delay);
      pendingTimers.add(timer);
      return timer;
    };
    const clearTimeoutWrapper = (timer: number): void => {
      pendingTimers.delete(timer);
      nativeClearTimeout(timer);
    };
    const requestAnimationFrameWrapper = (callback: FrameRequestCallback): number => {
      if (stopped) return 0;
      const id = nativeRequestAnimationFrame((time: number) => {
        if (stopped) return;
        pendingFrames.delete(id);
        callback(time);
      });
      pendingFrames.set(id, callback);
      return id;
    };
    const cancelAnimationFrameWrapper = (id: number): void => {
      pendingFrames.delete(id);
      nativeCancelAnimationFrame(id);
    };
    const queueMicrotaskWrapper = (callback: VoidFunction): void => {
      if (stopped) return;
      nativeQueueMicrotask(() => {
        if (!stopped) callback();
      });
    };
    const stopFacade = (): void => {
      stopped = true;
      for (const socket of sockets) {
        try {
          socket.close();
        } catch {
          // The socket may already be closed; nothing to release.
        }
      }
      sockets.clear();
      for (const timer of pendingTimers) {
        try {
          nativeClearTimeout(timer);
        } catch {
          // Already fired or cleared.
        }
      }
      pendingTimers.clear();
      for (const id of pendingFrames.keys()) {
        try {
          nativeCancelAnimationFrame(id);
        } catch {
          // Already cancelled.
        }
      }
      pendingFrames.clear();
      restoreConsole();
    };

    // Shadowing the UMD branch variables forces `self` (our facade), and
    // shadowing timers/console lets us tear the backend down completely.
    // The inner sourceURL is required: error-stack-parser mangles anonymous
    // eval frames, which breaks hook inspection in the DevTools frontend.
    // oxlint-disable-next-line typescript/no-implied-eval
    const compile = new Function(
      "window",
      "self",
      "module",
      "exports",
      "define",
      "setTimeout",
      "clearTimeout",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "queueMicrotask",
      "console",
      `${validated.source}\n;return self.ReactDevToolsBackend;\n//# sourceURL=react-devtools-backend.js`
    ) as (
      window: unknown,
      self: unknown,
      module: undefined,
      exports: undefined,
      define: undefined,
      setTimeout: typeof setTimeoutWrapper,
      clearTimeout: typeof clearTimeoutWrapper,
      requestAnimationFrame: typeof requestAnimationFrameWrapper,
      cancelAnimationFrame: typeof cancelAnimationFrameWrapper,
      queueMicrotask: typeof queueMicrotaskWrapper,
      console: unknown
    ) => BackendModule | undefined;

    let backend: BackendModule | undefined;
    let backendHook: BackendHook | undefined;
    try {
      backend = compile(
        facadeWindow,
        facadeWindow,
        undefined,
        undefined,
        undefined,
        setTimeoutWrapper,
        clearTimeoutWrapper,
        requestAnimationFrameWrapper,
        cancelAnimationFrameWrapper,
        queueMicrotaskWrapper,
        nativeConsole
      );
      if (
        backend === undefined ||
        typeof backend.initialize !== "function" ||
        typeof backend.connectToDevTools !== "function"
      ) {
        throw new Error("React DevTools backend did not load");
      }
      backend.initialize();
      backendHook = Reflect.get(facadeWindow, "__REACT_DEVTOOLS_GLOBAL_HOOK__", facadeWindow) as
        | BackendHook
        | undefined;
      if (
        backendHook === undefined ||
        typeof backendHook.inject !== "function" ||
        typeof backendHook.onCommitFiberRoot !== "function"
      ) {
        throw new Error("React DevTools backend did not install its hook");
      }
    } catch (error) {
      stopFacade();
      throw error;
    }

    const rendererRestores: Array<() => void> = [];
    const adapter: BackendAdapter = {
      active: true,
      rendererIds: new Map(),
      hook: backendHook,
      inject: (renderer: unknown): number => {
        const record =
          renderer !== null && (typeof renderer === "object" || typeof renderer === "function")
            ? (renderer as Record<string, unknown>)
            : undefined;
        const hadScheduleRefresh =
          record !== undefined && Object.prototype.hasOwnProperty.call(record, "scheduleRefresh");
        const originalScheduleRefresh = record?.scheduleRefresh;
        const id = backendHook.inject(renderer);
        if (
          record !== undefined &&
          record.scheduleRefresh !== originalScheduleRefresh &&
          typeof originalScheduleRefresh === "function"
        ) {
          rendererRestores.push(() => {
            if (hadScheduleRefresh) {
              Reflect.set(record, "scheduleRefresh", originalScheduleRefresh);
            } else {
              Reflect.deleteProperty(record, "scheduleRefresh");
            }
          });
        }
        return id;
      },
      restore: () => {
        for (const restore of rendererRestores) {
          try {
            restore();
          } catch {
            // Renderer internals may be frozen after teardown.
          }
        }
        rendererRestores.length = 0;
      },
    };
    adapters.push(adapter);

    for (const record of renderers.values()) {
      try {
        adapter.rendererIds.set(record.id, adapter.inject(record.renderer));
      } catch (error) {
        console.error(
          "[open-orpheus:react-hook] React DevTools renderer replay injection failed",
          error
        );
      }
    }
    for (const record of renderers.values()) {
      const backendId = adapter.rendererIds.get(record.id) ?? record.id;
      const mounted = roots.get(record.id);
      if (mounted === undefined) continue;
      for (const root of mounted) {
        try {
          backendHook.onCommitFiberRoot(backendId, root, undefined, undefined);
        } catch (error) {
          console.error(
            "[open-orpheus:react-hook] React DevTools root replay commit failed",
            error
          );
        }
      }
    }

    try {
      backend.connectToDevTools({ host: validated.host, port: validated.port });
    } catch (error) {
      adapter.active = false;
      const index = adapters.indexOf(adapter);
      if (index !== -1) adapters.splice(index, 1);
      adapter.restore();
      stopFacade();
      throw error;
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      adapter.active = false;
      const index = adapters.indexOf(adapter);
      if (index !== -1) adapters.splice(index, 1);
      adapter.restore();
      stopFacade();
    };
  };

  const shimApi: ReactHookShim = {
    getRenderers: () =>
      [...renderers.values()].map((record) => ({
        id: record.id,
        renderer: record.renderer,
      })),
    getFiberRoots: (rendererId) => getFiberRoots(rendererId),
    onCommit: (listener) => addScopedListener(commitListeners, listener, "commit"),
    onUnmount: (listener) => addScopedListener(unmountListeners, listener, "unmount"),
    onRenderer: (listener) => addScopedListener(rendererListeners, listener, "renderer"),
    attachDevtoolsBackend: (source, options) => attachDevtoolsBackend(source, options),
  };

  const api = {
    register,
    unregister(id: string): boolean {
      const record = consumers.get(id);
      if (record === undefined) return false;
      consumers.delete(id);
      record.dispose();
      return true;
    },
  };

  window.addEventListener("pagehide", (event: PageTransitionEvent) => {
    if (event.persisted) return;
    for (const record of consumers.values()) {
      try {
        record.dispose();
      } catch (error) {
        console.error(`[open-orpheus:react-hook] Cleanup for "${record.id}" failed`, error);
      }
    }
    consumers.clear();
  });

  const namespace =
    existingNamespace !== null && typeof existingNamespace === "object"
      ? (existingNamespace as Record<string, unknown>)
      : {};
  namespace.ReactHook = api;
  try {
    targetWindow.OpenOrpheus = namespace;
  } catch (error) {
    console.error("[open-orpheus:react-hook] Failed to expose window.OpenOrpheus.ReactHook", error);
  }
}
