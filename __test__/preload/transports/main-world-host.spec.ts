import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      (globalThis as unknown as { window: Record<string, unknown> }).window[key] = value;
    },
    executeInMainWorld: ({
      func,
      args,
    }: {
      func: (...args: unknown[]) => unknown;
      args: unknown[];
    }) => func(...args),
  },
  ipcRenderer: { on: vi.fn(), off: vi.fn(), send: vi.fn() },
}));

import { createMainWorldHost } from "@preload/transports/main-world-host";

const scope = globalThis as unknown as { window: Record<string, unknown> };

beforeEach(() => {
  scope.window = {};
});

describe("createMainWorldHost", () => {
  it("assigns and removes a real window global", () => {
    const host = createMainWorldHost();
    const api = { greet: () => "hi" };

    const handle = host.expose("demoApi", api);
    expect(scope.window.demoApi).toBe(api);

    handle.dispose();
    expect("demoApi" in scope.window).toBe(false);
    host.dispose();
  });

  it("serves mounts locally and returns NoRoute for missing routes", async () => {
    const host = createMainWorldHost();
    host.mount("demo", { ping: () => "pong" });

    const surface = scope.window.__ooBridge as {
      request(route: string, args: unknown[]): Promise<unknown>;
    };
    await expect(surface.request("demo.ping", [])).resolves.toEqual({
      ok: true,
      value: "pong",
    });
    await expect(surface.request("missing.ping", [])).resolves.toMatchObject({
      ok: false,
      error: { code: "NoRoute" },
    });

    host.dispose();
  });

  it("allows re-exposing after dispose, but not concurrently", () => {
    const host = createMainWorldHost();
    host.expose("demoApi", { version: 1 });

    expect(() => host.expose("demoApi", { version: 2 })).toThrow(
      /Cannot bind an API on top of an existing property/
    );

    host.dispose();
  });

  it("keeps a failed expose disposal retryable", () => {
    const host = createMainWorldHost();
    const handle = host.expose("demoApi", { version: 1 });

    const deletion = vi.spyOn(Reflect, "deleteProperty").mockReturnValueOnce(false);
    expect(() => handle.dispose()).toThrow(/Failed to remove main-world export/);
    expect(scope.window.demoApi).toEqual({ version: 1 });

    deletion.mockRestore();
    handle.dispose();
    expect("demoApi" in scope.window).toBe(false);
    host.dispose();
  });

  it("mirrors Electron by rejecting any existing window property", () => {
    scope.window.document = {};
    const host = createMainWorldHost();

    expect(() => host.expose("document", {})).toThrow(
      /Cannot bind an API on top of an existing property/
    );
    expect(() => host.expose("__proto__", {})).toThrow(
      /Cannot bind an API on top of an existing property/
    );

    host.dispose();
  });
});
