import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  executeInMainWorld: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  child: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { executeInMainWorld: mocks.executeInMainWorld },
  ipcRenderer: { invoke: mocks.invoke },
}));
vi.mock("virtual:react-devtools-backend-source", () => ({
  default: "self.ReactDevToolsBackend = {};",
}));

import { activate, deactivate } from "./preload";

function runtime() {
  const load = vi.fn(async (key: string) => {
    if (key === "@preload/logger") return { default: { child: mocks.child } };
    throw new Error(`unexpected registry key: ${key}`);
  });
  return { registry: { load } } as unknown as Parameters<typeof activate>[0];
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.invoke.mockReset();
  mocks.executeInMainWorld.mockReset();
  mocks.executeInMainWorld.mockReturnValue(null);
  mocks.child.mockReturnValue(mocks.logger);
  for (const method of Object.values(mocks.logger)) method.mockReset();
});

afterEach(async () => {
  await deactivate?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DevTools preload realm", () => {
  it("asks its main realm for the page port and injects the backend registration", async () => {
    mocks.invoke.mockResolvedValue(8123);
    await activate(runtime());

    expect(mocks.invoke).toHaveBeenCalledWith("devtools.getPort");
    expect(mocks.executeInMainWorld).toHaveBeenCalledTimes(1);
    const call = mocks.executeInMainWorld.mock.calls[0][0] as {
      func: (...args: unknown[]) => unknown;
      args: unknown[];
    };
    expect(call.args).toEqual([
      "self.ReactDevToolsBackend = {};",
      "127.0.0.1",
      8123,
      "io.github.yucling.devtools",
    ]);

    // The injected function must be self-contained and use only the public API.
    const registered: Array<{ setup: (context: unknown) => unknown; id: string }> = [];
    const cleanup = vi.fn();
    const attached = vi.fn(() => cleanup);
    const window = {
      OpenOrpheus: {
        ReactHook: {
          register: (setup: (context: unknown) => unknown, options: { id: string }) => {
            registered.push({ setup, id: options.id });
            return { id: options.id, dispose: vi.fn() };
          },
          unregister: vi.fn(),
        },
      },
    };
    runInNewContext(`(${call.func.toString()})(...__args)`, {
      __args: call.args,
      window,
      console,
    });
    expect(registered).toHaveLength(1);
    expect(registered[0].id).toBe("io.github.yucling.devtools");
    const shim = { attachDevtoolsBackend: attached };
    expect(registered[0].setup({ shim })).toBe(cleanup);
    expect(attached).toHaveBeenCalledWith("self.ReactDevToolsBackend = {};", {
      host: "127.0.0.1",
      port: 8123,
    });
  });

  it("retries until the main realm has registered its port handler", async () => {
    mocks.invoke
      .mockRejectedValueOnce(new Error("no handler registered"))
      .mockRejectedValueOnce(new Error("no handler registered"))
      .mockResolvedValue(8200);
    const pending = activate(runtime());
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    expect(mocks.executeInMainWorld).toHaveBeenCalledTimes(1);
  });

  it("gives up and skips the backend when the handler never becomes available", async () => {
    mocks.invoke.mockRejectedValue(new Error("no handler registered"));
    const pending = activate(runtime());
    await vi.advanceTimersByTimeAsync(2000);
    await pending;
    expect(mocks.executeInMainWorld).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalled();
  });

  it("skips injection for non-orpheus pages without a valid port", async () => {
    mocks.invoke.mockResolvedValue(null);
    await activate(runtime());
    expect(mocks.executeInMainWorld).not.toHaveBeenCalled();
    await deactivate?.();
    expect(mocks.executeInMainWorld).not.toHaveBeenCalled();
  });

  it("does not mark the backend registered when injection fails", async () => {
    mocks.invoke.mockResolvedValue(8100);
    mocks.executeInMainWorld.mockReturnValue("TypeError: failed");
    await activate(runtime());
    expect(mocks.logger.warn).toHaveBeenCalled();
    await deactivate?.();
    expect(mocks.executeInMainWorld).toHaveBeenCalledTimes(1);
  });

  it("unregisters the backend in the page main world on deactivate", async () => {
    mocks.invoke.mockResolvedValue(8100);
    await activate(runtime());
    mocks.executeInMainWorld.mockReset();
    mocks.executeInMainWorld.mockReturnValue(null);

    await deactivate?.();
    expect(mocks.executeInMainWorld).toHaveBeenCalledTimes(1);
    const call = mocks.executeInMainWorld.mock.calls[0][0] as {
      func: (...args: unknown[]) => unknown;
      args: unknown[];
    };
    expect(call.args).toEqual(["io.github.yucling.devtools"]);
    const unregister = vi.fn();
    runInNewContext(`(${call.func.toString()})(...__args)`, {
      __args: call.args,
      window: { OpenOrpheus: { ReactHook: { unregister } } },
      console,
    });
    expect(unregister).toHaveBeenCalledWith("io.github.yucling.devtools");

    // Deactivate is idempotent now that the registration is gone.
    await deactivate?.();
    expect(mocks.executeInMainWorld).toHaveBeenCalledTimes(1);
  });
});
