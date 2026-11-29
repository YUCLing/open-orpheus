import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  installPreloadPlugins: vi.fn(),
  pluginManagerRegistry: { load: {}, realm: "plugin-manager" },
}));

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: hoisted.exposeInMainWorld,
  },
}));

vi.mock("@preload/transports/ipc-renderer-bridge", () => ({
  IpcRendererBridge: class {
    info = { id: "ipc-renderer", meta: {} };
    send() {}
    onFrame() {
      return () => {};
    }
    close() {}
  },
}));

vi.mock("@preload/transports/main-world-bridge", () => ({
  MainWorldBridge: class {
    info = { id: "main-world", meta: {} };
    constructor() {
      hoisted.exposeInMainWorld("__ooBridge", {});
    }
    send() {}
    onFrame() {
      return () => {};
    }
    close() {}
  },
}));

vi.mock("@preload/plugin", () => ({
  installPreloadPlugins: hoisted.installPreloadPlugins,
}));

vi.mock("../../src/preload/plugin/index", () => ({
  installPreloadPlugins: hoisted.installPreloadPlugins,
}));

vi.mock("virtual:open-orpheus/registry/plugin-manager", () => ({
  load: hoisted.pluginManagerRegistry.load,
  realm: hoisted.pluginManagerRegistry.realm,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("window preload entry points", () => {
  it("exposes the surface and the window environment for each window", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn() });

    await import("../../src/windows/desktop-lyrics");
    await import("../../src/windows/desktop-lyrics-preview");
    await import("../../src/windows/manage");
    await import("../../src/windows/menu");
    await import("../../src/windows/mini-player");
    await import("../../src/windows/plugin-manager");

    expect(hoisted.exposeInMainWorld).toHaveBeenCalledWith("__ooBridge", expect.anything());
    expect(hoisted.exposeInMainWorld).toHaveBeenCalledWith("platform", process.platform);
    expect(hoisted.exposeInMainWorld).toHaveBeenCalledWith("versions", process.versions);
  });

  it("installs plugins in the plugin-manager preload with its own hub", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    hoisted.installPreloadPlugins.mockClear();

    await import("../../src/windows/plugin-manager");

    expect(hoisted.installPreloadPlugins).toHaveBeenCalledWith(
      hoisted.pluginManagerRegistry.load,
      hoisted.pluginManagerRegistry.realm,
      expect.objectContaining({
        hub: expect.anything(),
        onControl: expect.any(Function),
        beforeDeactivate: expect.any(Function),
      })
    );
  });

  it("exposes the plugin-manager host bridge", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    hoisted.exposeInMainWorld.mockClear();
    hoisted.installPreloadPlugins.mockClear();

    await import("../../src/windows/plugin-manager");

    const [name, bridge] = hoisted.exposeInMainWorld.mock.calls.at(-1)! as [
      string,
      import("@shared/contracts/plugin-configuration").PluginManagerHostBridge,
    ];
    expect(name).toBe("pluginManagerHost");

    const options = hoisted.installPreloadPlugins.mock.calls.at(-1)![2] as {
      onControl(control: {
        ready: Promise<void>;
        loader: { waitForSnapshot(id: string): Promise<unknown> };
      }): void;
      beforeDeactivate(id: string, desired: { enabled: boolean; revision: number }): unknown;
    };
    const waitForSnapshot = vi.fn().mockResolvedValue({ state: { kind: "running" } });
    options.onControl({ ready: Promise.resolve(), loader: { waitForSnapshot } });

    await expect(bridge.waitForRealm("p")).resolves.toEqual({ kind: "running" });
    expect(waitForSnapshot).toHaveBeenCalledWith("p");

    const dispose = vi.fn();
    bridge.setConfigurationHost({ dispose });
    await options.beforeDeactivate("p", { enabled: false, revision: 4 });
    expect(dispose).toHaveBeenCalledWith("p", 4);
  });
});
