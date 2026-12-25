import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";

import { afterEach, expect, it, vi } from "vitest";

import { installReactHookRuntimeInMainWorld } from "../../src/preload/reactHook/runtime";

const require = createRequire(import.meta.url);
const backendSource = readFileSync(require.resolve("react-devtools-core/dist/backend.js"), "utf8");

interface FakeSocket {
  url: string;
  readyState: number;
  OPEN: number;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
}

function createRuntime() {
  const sockets: FakeSocket[] = [];
  const sandbox: Record<string, unknown> = {
    document: {
      featurePolicy: undefined,
      createElement: () => ({ style: {} }),
      documentElement: {},
    },
    navigator: { userAgent: "test" },
    performance: { now: () => Date.now() },
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
    queueMicrotask,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    scrollTo: () => undefined,
    getComputedStyle: () => ({}),
  };
  sandbox.WebSocket = function (url: string) {
    const socket: FakeSocket = {
      url,
      readyState: 0,
      OPEN: 1,
      send: vi.fn(),
      close: vi.fn(function (this: FakeSocket) {
        this.readyState = 3;
      }),
    };
    sockets.push(socket);
    return socket;
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  runInNewContext(`(${installReactHookRuntimeInMainWorld.toString()})()`, sandbox);

  const window = sandbox as Record<string, unknown> & {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      inject(renderer: unknown): number;
      onCommitFiberRoot(id: number, root: unknown, priority?: number, didError?: boolean): void;
      getFiberRoots(id: number): Set<unknown>;
    };
  };
  const api = (
    window.OpenOrpheus as {
      ReactHook: {
        register(
          setup: (context: {
            shim: {
              attachDevtoolsBackend: (
                source: string,
                options: { host: string; port: number }
              ) => () => void;
            };
          }) => void
        ): { id: string; dispose(): void };
        unregister(id: string): boolean;
      };
    }
  ).ReactHook;
  return { sandbox, sockets, window, api };
}

function renderer() {
  return {
    version: "18.2.0",
    bundleType: 0,
    currentDispatcherRef: { current: null },
    findFiberByHostInstance: () => null,
    rendererPackageName: "react-dom",
  };
}

function root() {
  const fiberRoot = {
    current: {
      tag: 3,
      memoizedState: { element: { type: "div", props: {} } },
      child: null,
      sibling: null,
      stateNode: {} as unknown,
      alternate: null,
    },
  };
  fiberRoot.current.stateNode = fiberRoot;
  return fiberRoot;
}

let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});

it("attaches the stock React DevTools backend to a facade and replays existing roots", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { sockets, window, api } = createRuntime();
  const globalHook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const rendererId = globalHook.inject(renderer());
  const mounted = root();
  globalHook.onCommitFiberRoot(rendererId, mounted, 1);

  api.register(({ shim }) => {
    cleanup = shim.attachDevtoolsBackend(backendSource, { host: "127.0.0.1", port: 8123 });
  });

  // The framework keeps ownership of the real global hook.
  expect(window.__REACT_DEVTOOLS_GLOBAL_HOOK__).toBe(globalHook);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].url).toBe("ws://127.0.0.1:8123");
  expect(error).not.toHaveBeenCalled();

  // The backend's own hook is isolated on the facade, so disposing closes only
  // the backend's socket.
  cleanup?.();
  expect(sockets[0].close).toHaveBeenCalledTimes(1);
});

it("forwards later React events and disposes without leaving page timers", () => {
  vi.useFakeTimers();
  try {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sockets, window, api } = createRuntime();
    const globalHook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;

    api.register(({ shim }) => {
      cleanup = shim.attachDevtoolsBackend(backendSource, { host: "127.0.0.1", port: 8124 });
    });

    // Late renderer and commit events flow through the backend's facade without
    // touching the framework-owned global hook.
    const rendererId = globalHook.inject(renderer());
    const mounted = root();
    globalHook.onCommitFiberRoot(rendererId, mounted, 3);
    expect(globalHook.getFiberRoots(rendererId).has(mounted)).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);

    // A failed connection schedules retries through the facade's timer; dispose
    // cancels them and stops the backend from reconnecting.
    sockets[0].onopen?.();
    cleanup?.();
    cleanup = undefined;
    const timerCount = vi.getTimerCount();
    expect(timerCount).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
