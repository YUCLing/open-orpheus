import type { BrowserWindow } from "electron";
import { vi } from "vitest";

type Handler = (ctx: unknown, ...args: unknown[]) => unknown;

// The mock factory and the spec can receive different module instances, so the
// registry lives on globalThis to keep them in sync.
const registry = ((
  globalThis as unknown as {
    __fakeBridgeHandlers?: WeakMap<object, Map<string, Handler>>;
  }
).__fakeBridgeHandlers ??= new WeakMap<object, Map<string, Handler>>());

/**
 * Stand-in for `mountIpcHandlers`: registers the contract implementation on the
 * fake `webContents` and exposes a typed emitter that writes the old-style
 * channel names to `send`, which is what the module specs assert on.
 */
export function fakeMount(
  contents: object,
  prefix: string,
  impl: Record<string, unknown>
): { emit: unknown; dispose(): void } {
  // Mounts accumulate: one window can serve several prefixes.
  const handlers = registry.get(contents) ?? new Map<string, Handler>();

  const walk = (value: Record<string, unknown>, path: string[]): void => {
    for (const [key, child] of Object.entries(value)) {
      if (path.length === 1 && key === "events") continue;
      if (typeof child === "function") {
        handlers.set([...path, key].join("."), child as Handler);
      } else if (child !== null && typeof child === "object" && !Array.isArray(child)) {
        walk(child as Record<string, unknown>, [...path, key]);
      }
    }
  };
  walk(impl, [prefix]);

  registry.set(contents, handlers);

  return {
    emit: buildEmitter(prefix, contents),
    dispose: vi.fn(),
  };
}

/** Invoke a handler registered by `fakeMount` on a fake `webContents`. */
/** Whether `fakeMount` registered a handler for `channel` on `contents`. */
export function hasMounted(contents: object, channel: string): boolean {
  return registry.get(contents)?.has(channel) ?? false;
}

export function invokeMounted(contents: object, channel: string, ...args: unknown[]): unknown {
  const handler = registry.get(contents)?.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return handler({}, ...args);
}

function buildEmitter(route: string, contents: object): unknown {
  const build = (path: string[]): unknown => {
    const target = (...args: unknown[]): void => {
      const send = (contents as { send: (...a: unknown[]) => void }).send;
      send([route, ...path].join("."), ...args);
    };
    return new Proxy(target, {
      get(_target, property) {
        if (typeof property === "symbol") return undefined;
        return build([...path, property]);
      },
    });
  };
  return build([]);
}

/**
 * Minimal `BrowserWindow` stand-in for bridge tests.
 */
export function createFakeWindow() {
  const send = vi.fn();
  const handle = vi.fn();
  const on = vi.fn();
  const wc = {
    send,
    isDestroyed: () => false,
    ipc: { handle },
  };
  const wnd = {
    webContents: wc,
    isDestroyed: () => false,
    on,
  } as unknown as BrowserWindow;

  return {
    wnd,
    send,
    /** Invoke a handler mounted for this window by channel name. */
    invoke(channel: string, ...args: unknown[]) {
      return invokeMounted(wc, channel, ...args);
    },
    /** Fire every `closed` listener installed by the handlers. */
    close() {
      const calls = on.mock.calls.filter(([name]) => name === "closed");
      if (calls.length === 0) throw new Error("No closed listener registered");
      for (const [, listener] of calls) (listener as () => void)();
    },
  };
}
