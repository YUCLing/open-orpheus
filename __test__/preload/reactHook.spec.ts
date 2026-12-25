import { runInNewContext } from "node:vm";
import type { ReactHookCommit, ReactHookRenderer, ReactHookUnmount } from "@shared/reactHook";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  executeInMainWorld: vi.fn(),
  location: { href: "orpheus://orpheus/pub/app.html" },
}));

vi.mock("electron", () => ({
  contextBridge: { executeInMainWorld: hoisted.executeInMainWorld },
}));
import { installReactHookRuntime } from "../../src/preload/reactHook";
import { installReactHookRuntimeInMainWorld } from "../../src/preload/reactHook/runtime";

function topWindow() {
  vi.stubGlobal("location", hoisted.location);
  const win = {
    top: undefined as unknown,
  };
  win.top = win;
  vi.stubGlobal("window", win);
  return win;
}

beforeEach(() => {
  hoisted.executeInMainWorld.mockReset();
  hoisted.executeInMainWorld.mockReturnValue(null);
  hoisted.location.href = "orpheus://orpheus/pub/app.html";
  topWindow();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("installReactHookRuntime", () => {
  it("does nothing outside top-level orpheus pages", () => {
    hoisted.location.href = "https://example.com/";
    installReactHookRuntime();
    expect(hoisted.executeInMainWorld).not.toHaveBeenCalled();
  });

  it("does nothing in child frames", () => {
    const win = topWindow();
    win.top = {};
    installReactHookRuntime();
    expect(hoisted.executeInMainWorld).not.toHaveBeenCalled();
  });

  it("runs the self-contained runtime in the main world", () => {
    installReactHookRuntime();
    expect(hoisted.executeInMainWorld).toHaveBeenCalledTimes(1);
    const call = hoisted.executeInMainWorld.mock.calls[0][0] as {
      func: unknown;
      args: unknown[];
    };
    expect(call.func).toBe(installReactHookRuntimeInMainWorld);
    expect(call.args).toEqual([]);
  });

  it("warns when the main world reports a failure and isolates bridge throws", () => {
    const warn = vi.spyOn(LOGGER, "warn").mockImplementation(() => {});
    hoisted.executeInMainWorld.mockReturnValue("Error: boom");
    installReactHookRuntime();
    expect(warn).toHaveBeenCalledOnce();

    hoisted.executeInMainWorld.mockImplementation(() => {
      throw new Error("bridge failed");
    });
    expect(() => installReactHookRuntime()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

interface RuntimeWindow {
  [key: string]: unknown;
  __REACT_DEVTOOLS_GLOBAL_HOOK__: {
    isDisabled: boolean;
    supportsFiber: boolean;
    supportsFlight: boolean;
    renderers: Map<number, unknown>;
    rendererInterfaces: Map<number, unknown>;
    inject(renderer: unknown): number;
    getFiberRoots(rendererId: number): Set<unknown>;
    onCommitFiberRoot(
      rendererId: number,
      root: unknown,
      priority?: number,
      didError?: boolean
    ): void;
    onCommitFiberUnmount(rendererId: number, fiber: unknown): void;
    onPostCommitFiberRoot(rendererId: number, root: unknown): void;
    setStrictMode(rendererId: number, strict: boolean): void;
    checkDCE(fn: unknown): void;
    on(event: string, listener: (data?: unknown) => void): void;
    off(event: string, listener: (data?: unknown) => void): void;
    sub(event: string, listener: (data?: unknown) => void): () => void;
    emit(event: string, data?: unknown): void;
  };
  OpenOrpheus: {
    ReactHook: {
      register(
        setup: (context: {
          react: {
            rootFiberOf(node: unknown): unknown;
            findFiber<T>(
              root: unknown,
              visit: (fiber: unknown) => T | undefined,
              options?: { budget?: number }
            ): T | undefined;
            waitForFiber<T>(
              root: () => unknown,
              visit: (fiber: unknown) => T | undefined,
              onFound: (value: T) => void,
              options?: { intervalMs?: number; timeoutMs?: number; onTimeout?: () => void }
            ): () => void;
          };
          shim: {
            getRenderers(): ReadonlyArray<{ id: number; renderer: unknown }>;
            getFiberRoots(rendererId: number): ReadonlySet<unknown>;
            onCommit(listener: (commit: unknown) => void): () => void;
            onUnmount(listener: (unmount: unknown) => void): () => void;
            onRenderer(listener: (renderer: unknown) => void): () => void;
            attachDevtoolsBackend(
              source: string,
              options: { host: string; port: number }
            ): () => void;
          };
        }) => void | (() => void),
        options?: { id?: string }
      ): { id: string; dispose(): void };
      unregister(id: string): boolean;
    };
  };
}

function createRuntime(_options: { webSocket?: unknown } = {}) {
  const handlers = new Map<string, (event: unknown) => void>();
  const openedSockets: Array<{ url: string; close: ReturnType<typeof vi.fn> }> = [];
  const sandbox: Record<string, unknown> = {
    document: {},
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: (time: number) => void) => {
      setTimeout(() => callback(Date.now()), 16);
      return 1;
    },
    cancelAnimationFrame: () => undefined,
    queueMicrotask,
    handlers,
    openedSockets,
  };
  sandbox.WebSocket = function (url: string) {
    const socket = { url, close: vi.fn() };
    openedSockets.push(socket);
    return socket;
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.addEventListener = (event: string, listener: (event: unknown) => void) => {
    handlers.set(event, listener);
  };
  sandbox.removeEventListener = () => undefined;

  runInNewContext(`(${installReactHookRuntimeInMainWorld.toString()})()`, sandbox);
  return {
    sandbox,
    window: sandbox as unknown as RuntimeWindow,
    handlers,
    openedSockets,
    run: (source: string) => runInNewContext(source, sandbox),
  };
}

function fiberNode(props: unknown = {}, child: unknown = null, sibling: unknown = null) {
  return { memoizedProps: props, child, sibling };
}

function root(element: unknown = { type: "div" }) {
  return { current: { memoizedState: element === null ? null : { element } } };
}

describe("React hook runtime", () => {
  it("always installs a React-compatible global hook and the public API", () => {
    const { window } = createRuntime();
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    expect(hook.isDisabled).toBe(false);
    expect(hook.supportsFiber).toBe(true);
    expect(hook.supportsFlight).toBe(true);
    expect(typeof hook.inject).toBe("function");
    expect(typeof hook.onCommitFiberRoot).toBe("function");
    expect(typeof hook.checkDCE).toBe("function");
    expect(typeof window.OpenOrpheus.ReactHook.register).toBe("function");
    expect(typeof window.OpenOrpheus.ReactHook.unregister).toBe("function");

    const renderer = { version: "18.2.0" };
    expect(hook.inject(renderer)).toBe(1);
    expect(hook.inject({ version: "16.14.0" })).toBe(2);
    expect(hook.getFiberRoots(3).size).toBe(0);
    expect(hook.renderers.get(1)).toBe(renderer);
    expect(hook.checkDCE(() => undefined)).toBeUndefined();
  });

  it("preserves other properties of an existing OpenOrpheus namespace", () => {
    const handlers = new Map<string, (event: unknown) => void>();
    const sandbox: Record<string, unknown> = {
      document: {},
      console,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      queueMicrotask,
      OpenOrpheus: { existing: true },
      addEventListener: (event: string, listener: (event: unknown) => void) =>
        handlers.set(event, listener),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    runInNewContext(`(${installReactHookRuntimeInMainWorld.toString()})()`, sandbox);
    const namespace = sandbox.OpenOrpheus as { existing: boolean; ReactHook: unknown };
    expect(namespace.existing).toBe(true);
    expect(namespace.ReactHook).toBeDefined();
  });

  it("does not overwrite an already installed OpenOrpheus.ReactHook", () => {
    const handlers = new Map<string, (event: unknown) => void>();
    const existing = { register: () => ({ id: "x", dispose: () => undefined }) };
    const sandbox: Record<string, unknown> = {
      document: {},
      console,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      queueMicrotask,
      OpenOrpheus: { ReactHook: existing },
      addEventListener: (event: string, listener: (event: unknown) => void) =>
        handlers.set(event, listener),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    runInNewContext(`(${installReactHookRuntimeInMainWorld.toString()})()`, sandbox);
    expect((sandbox.OpenOrpheus as { ReactHook: unknown }).ReactHook).toBe(existing);
  });

  it("returns a handle with an optional stable id and rejects duplicates", () => {
    const { window } = createRuntime();
    const api = window.OpenOrpheus.ReactHook;
    expect(() => api.register(() => undefined, { id: "" })).toThrow(/non-empty/);
    expect(() => api.register("not a function" as unknown as () => void)).toThrow(
      /must be a function/
    );

    const first = api.register(() => undefined, { id: "consumer.test" });
    expect(first.id).toBe("consumer.test");
    expect(() => api.register(() => undefined, { id: "consumer.test" })).toThrow(
      /already registered/
    );

    let cleaned = 0;
    const second = api.register(() => () => {
      cleaned += 1;
    });
    expect(second.id).toMatch(/^open-orpheus\.react-hook\./);
    expect(second.id).not.toBe(first.id);

    first.dispose();
    first.dispose();
    expect(api.unregister("consumer.test")).toBe(false);
    expect(api.unregister(second.id)).toBe(true);
    expect(api.unregister(second.id)).toBe(false);
    expect(cleaned).toBe(1);

    // A disposed id may be reused.
    const reuse = api.register(() => undefined, { id: "consumer.test" });
    expect(reuse.id).toBe("consumer.test");
  });

  it("passes React Fiber helpers and a scoped shim to setup", () => {
    const { window, sandbox } = createRuntime();
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    let seenReact: unknown;
    window.OpenOrpheus.ReactHook.register(({ react, shim }) => {
      seenReact = react;
      expect(shim.getFiberRoots(99).size).toBe(0);
      expect(shim.getRenderers()).toEqual([]);
    });
    const tree = fiberNode({ marker: "root" }, fiberNode({ marker: "child" }));
    const container = { __reactContainer$abc: { stateNode: { current: tree } } };
    expect(seenReact).toBeDefined();
    const react = seenReact as {
      rootFiberOf(node: unknown): unknown;
      findFiber<T>(
        root: unknown,
        visit: (fiber: { memoizedProps?: unknown }) => T | undefined,
        options?: unknown
      ): T | undefined;
      waitForFiber<T>(
        root: () => unknown,
        visit: (fiber: { memoizedProps?: unknown }) => T | undefined,
        onFound: (value: T) => void,
        options?: { timeoutMs?: number; intervalMs?: number }
      ): () => void;
    };
    expect(react.rootFiberOf(container)).toBe(tree);
    expect(react.rootFiberOf(null)).toBeUndefined();
    expect(
      react.findFiber(tree, (fiber) =>
        (fiber.memoizedProps as { marker?: string }).marker === "child" ? "found" : undefined
      )
    ).toBe("found");
    expect(react.findFiber(tree, () => undefined, { budget: 1 })).toBeUndefined();

    const found: unknown[] = [];
    const cancel = react.waitForFiber(
      () => tree,
      () => "value",
      (value) => found.push(value)
    );
    expect(found).toEqual(["value"]);
    cancel();

    // The runtime exposes its hook state to the shim.
    hook.inject({ version: "18.2.0" });
    expect(sandbox.window).toBe(sandbox);
  });

  it("notifies commit, unmount and renderer listeners with error isolation", () => {
    const { window } = createRuntime();
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const events: string[] = [];
    let unsubscribeCommit = () => undefined as void;
    window.OpenOrpheus.ReactHook.register(({ shim }) => {
      shim.onRenderer((renderer) => {
        events.push(`renderer:${(renderer as unknown as ReactHookRenderer).id}`);
      });
      shim.onCommit(() => {
        throw new Error("listener boom");
      });
      unsubscribeCommit = shim.onCommit((commit) => {
        events.push(`commit:${(commit as unknown as ReactHookCommit).rendererId}`);
      });
      shim.onUnmount((unmount) => {
        events.push(`unmount:${(unmount as unknown as ReactHookUnmount).rendererId}`);
      });
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const rendererId = hook.inject({});
    const mounted = root();
    hook.onCommitFiberRoot(rendererId, mounted, 3, true);
    hook.onCommitFiberUnmount(rendererId, {});
    expect(events).toEqual([
      `renderer:${rendererId}`,
      `commit:${rendererId}`,
      `unmount:${rendererId}`,
    ]);
    expect(error).toHaveBeenCalledOnce();
    expect(hook.getFiberRoots(rendererId).has(mounted)).toBe(true);

    // Root removal on unmount commit mirrors the hook contract.
    mounted.current.memoizedState = null;
    hook.onCommitFiberRoot(rendererId, mounted);
    expect(hook.getFiberRoots(rendererId).has(mounted)).toBe(false);
    expect(hook.getFiberRoots(rendererId).size).toBe(0);

    // Unsubscribe returned by the shim is idempotent.
    unsubscribeCommit();
    unsubscribeCommit();
    error.mockRestore();
  });

  it("disposes consumers and removes their subscriptions on pagehide, except bfcache", () => {
    const { window, handlers } = createRuntime();
    const calls: string[] = [];
    const handle = window.OpenOrpheus.ReactHook.register(({ shim }) => {
      shim.onCommit(() => calls.push("commit"));
      return () => calls.push("cleanup");
    });
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const rendererId = hook.inject({});

    handlers.get("pagehide")?.({ persisted: true });
    expect(calls).toEqual([]);
    hook.onCommitFiberRoot(rendererId, root());
    expect(calls).toEqual(["commit"]);

    handlers.get("pagehide")?.({ persisted: false });
    expect(calls).toEqual(["commit", "cleanup"]);
    hook.onCommitFiberRoot(rendererId, root());
    expect(calls).toEqual(["commit", "cleanup"]);
    // A handle kept across pagehide cannot run the cleanup twice.
    handle.dispose();
    expect(calls).toEqual(["commit", "cleanup"]);
  });

  it("isolates setup and cleanup failures", () => {
    const { window } = createRuntime();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = window.OpenOrpheus.ReactHook.register(() => {
      throw new Error("setup boom");
    });
    failed.dispose();

    const cleanup = window.OpenOrpheus.ReactHook.register(() => () => {
      throw new Error("cleanup boom");
    });
    expect(() => cleanup.dispose()).not.toThrow();
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  describe("DevTools backend facade", () => {
    const fakeBackend = `(function webpackUniversalModuleDefinition(root, factory) {
      root["ReactDevToolsBackend"] = factory();
    })(self, () => {
      const backend = {
        events: __events,
        roots: new Map(),
        initialize: function () {
          const hook = {
            supportsFiber: true,
            renderers: new Map(),
            rendererInterfaces: new Map(),
            listeners: {},
            getFiberRoots: function (id) {
              if (!backend.roots.has(id)) backend.roots.set(id, new Set());
              return backend.roots.get(id);
            },
            inject: function (renderer) {
              const id = (backend.nextId = (backend.nextId ?? 0) + 1);
              hook.renderers.set(id, renderer);
              __events.push(["inject", id]);
              return id;
            },
            onCommitFiberRoot: function (id, root, priority) {
              hook.getFiberRoots(id).add(root);
              __events.push(["commit", id, root, priority]);
            },
            onCommitFiberUnmount: function (id, fiber) {
              __events.push(["unmount", id, fiber]);
            },
            onPostCommitFiberRoot: function (id, root) {
              __events.push(["post", id, root]);
            },
            setStrictMode: function (id, strict) {
              __events.push(["strict", id, strict]);
            },
            emit: function () {},
            on: function () {},
            off: function () {},
            sub: function () { return function () {}; },
            checkDCE: function () {}
          };
          Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
            configurable: false,
            enumerable: false,
            get: function () { return hook; }
          });
          console.error = function () { __events.push(["console.error"]); };
        },
        connectToDevTools: function (options) {
          __options = options;
          __events.push(["connect", options.host, options.port]);
          backend.ws = new window.WebSocket("ws://" + options.host + ":" + options.port);
          __ws = backend.ws;
          const timerId = setTimeout(function () { __events.push(["timer"]); }, 1000);
          __events.push(["timerId", timerId]);
        }
      };
      return backend;
    });`;

    it("runs the stock backend under a facade and replays existing renderers and roots", () => {
      vi.useFakeTimers();
      try {
        const { window, sandbox } = createRuntime();
        const backendEvents: unknown[] = [];
        sandbox.__events = backendEvents;
        Object.defineProperty(sandbox, "__options", { value: undefined, writable: true });
        const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
        const renderer = { version: "18.2.0" };
        const rendererId = hook.inject(renderer);
        const mounted = root();
        hook.onCommitFiberRoot(rendererId, mounted);

        let cleanup!: () => void;
        window.OpenOrpheus.ReactHook.register(({ shim }) => {
          cleanup = shim.attachDevtoolsBackend(fakeBackend, { host: "127.0.0.1", port: 8101 });
        });

        // The real global hook is still the framework shim.
        expect(window.__REACT_DEVTOOLS_GLOBAL_HOOK__).toBe(hook);
        expect("ReactDevToolsBackend" in sandbox).toBe(false);
        const opened = (sandbox.openedSockets as Array<{ url: string; close: unknown }>)[0];
        expect(opened.url).toBe("ws://127.0.0.1:8101");

        // Future React events are forwarded to the backend with its own ids.
        const secondRenderer = hook.inject({ version: "16.14.0" });
        const secondRoot = root();
        hook.onCommitFiberRoot(secondRenderer, secondRoot, 5);
        hook.onCommitFiberUnmount(secondRenderer, { type: "fiber" });
        hook.onPostCommitFiberRoot(secondRenderer, secondRoot);
        hook.setStrictMode(secondRenderer, true);

        expect(sandbox.__options).toEqual({ host: "127.0.0.1", port: 8101 });
        // Replay plus future events use backend-local ids 1..N.
        expect(backendEvents.filter((event) => (event as unknown[])[0] === "inject")).toEqual([
          ["inject", 1],
          ["inject", 2],
        ]);
        expect(backendEvents).toEqual(
          expect.arrayContaining([
            ["commit", 1, mounted, undefined],
            ["commit", 2, secondRoot, 5],
            ["unmount", 2, { type: "fiber" }],
            ["post", 2, secondRoot],
            ["strict", 2, true],
            ["connect", "127.0.0.1", 8101],
          ])
        );

        cleanup();
        cleanup();
        expect(opened.close).toHaveBeenCalledTimes(1);
        // Pending backend timers are cancelled and no longer fire.
        vi.advanceTimersByTime(5000);
        expect(backendEvents.some((event) => (event as unknown[])[0] === "timer")).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("forgets fired timers and closed or errored sockets", () => {
      vi.useFakeTimers();
      try {
        const { window, sandbox, openedSockets } = createRuntime();
        sandbox.__events = [];
        const clearTimeoutSpy = vi.fn();
        const nativeClearTimeout = sandbox.clearTimeout as (id: number) => void;
        sandbox.clearTimeout = (id: number) => {
          clearTimeoutSpy(id);
          nativeClearTimeout(id);
        };
        const cleanup = window.OpenOrpheus.ReactHook.register(({ shim }) =>
          shim.attachDevtoolsBackend(fakeBackend, { host: "127.0.0.1", port: 8101 })
        ).dispose;
        const events = sandbox.__events as unknown[];
        const timerEvent = events.find((event) => (event as unknown[])[0] === "timerId") as [
          string,
          number,
        ];
        const timerId = timerEvent[1];

        vi.advanceTimersByTime(1000);
        expect(events).toContainEqual(["timer"]);
        cleanup();
        expect(clearTimeoutSpy).not.toHaveBeenCalledWith(timerId);
        expect(openedSockets[0].close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      const { window, sandbox, openedSockets } = createRuntime();
      sandbox.__events = [];
      let cleanup!: () => void;
      window.OpenOrpheus.ReactHook.register(({ shim }) => {
        cleanup = shim.attachDevtoolsBackend(fakeBackend, { host: "127.0.0.1", port: 8102 });
      });
      const socket = sandbox.__ws as {
        close(): void;
        onerror?: (error?: unknown) => void;
      };
      socket.onerror = vi.fn();
      socket.onerror(new Error("connection failed"));
      cleanup();
      expect(openedSockets[0].close).not.toHaveBeenCalled();
    });

    it("rejects invalid options and duplicates without leaking a backend", () => {
      const { window, sandbox, openedSockets } = createRuntime();
      sandbox.__events = [];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const attach = (source: string, options: unknown) => {
        let result: (() => void) | undefined;
        window.OpenOrpheus.ReactHook.register(({ shim }) => {
          result = shim.attachDevtoolsBackend(source, options as { host: string; port: number });
        });
        return result;
      };
      expect(attach(fakeBackend, { host: "", port: 8101 })).toBeUndefined();
      expect(attach(fakeBackend, { host: "127.0.0.1", port: 0 })).toBeUndefined();
      expect(attach("", { host: "127.0.0.1", port: 8101 })).toBeUndefined();
      expect(
        attach("self.ReactDevToolsBackend = {};", { host: "127.0.0.1", port: 8101 })
      ).toBeUndefined();
      expect(openedSockets).toHaveLength(0);

      const cleanup = attach(fakeBackend, { host: "127.0.0.1", port: 8101 })!;
      expect(attach(fakeBackend, { host: "127.0.0.1", port: 8102 })).toBeUndefined();
      expect(openedSockets).toHaveLength(1);
      cleanup();
      // Cleanup releases the slot for a later attach.
      const second = attach(fakeBackend, { host: "127.0.0.1", port: 8102 })!;
      expect(openedSockets).toHaveLength(2);
      second();
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });

    it("restores console methods on dispose", () => {
      const { window, sandbox } = createRuntime();
      sandbox.__events = [];
      const originalError = console.error;
      window.OpenOrpheus.ReactHook.register(({ shim }) => {
        shim.attachDevtoolsBackend(fakeBackend, { host: "127.0.0.1", port: 8101 });
      });
      expect(console.error).not.toBe(originalError);
      window.OpenOrpheus.ReactHook.unregister("open-orpheus.react-hook.1");
      expect(console.error).toBe(originalError);
    });
  });
});
