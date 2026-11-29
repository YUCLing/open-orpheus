import { describe, expect, it, vi } from "vitest";

import {
  evaluatePreloadModule,
  PreloadPluginLoader,
  PreloadPluginStatus,
} from "../../../src/preload/plugin/loader";
import { LifecycleStateKind } from "../../../src/shared/plugin/lifecycle";
import type { Registry } from "@shared/plugin/registry";
import { installLoggerStub } from "../../helpers/globals";

const logger = installLoggerStub();

function createRegistry(): Registry {
  return { load: () => Promise.resolve({}), keys: () => [] } as unknown as Registry;
}

const testGlobals = globalThis as typeof globalThis & {
  __preloadTest?: unknown;
  __preloadCross?: unknown;
  __preloadFirst?: unknown;
  __preloadSecond?: unknown;
  __preloadBDeactivated?: boolean;
  __preloadBDeactivate?: () => Promise<void>;
  __preloadAGateOff?: boolean;
  __preloadBGate?: Promise<void>;
};

describe("evaluatePreloadModule", () => {
  it("evaluates a CJS bundle with the provided require", () => {
    const fakeElectron = { ipcRenderer: {} };
    const module = evaluatePreloadModule(
      "module.exports = { electron: require('electron') };",
      "a",
      (id) => {
        if (id === "electron") return fakeElectron;
        throw new Error(`unexpected require ${id}`);
      }
    ) as { electron: unknown };

    expect(module.electron).toBe(fakeElectron);
  });

  it("provides the sandboxed preload wrapper globals", () => {
    const module = evaluatePreloadModule(
      "module.exports = { process: typeof process, global: typeof global };",
      "globals"
    ) as Record<string, string>;

    expect(module.process).toBe("object");
    expect(module.global).toBe("object");
  });

  it("propagates require errors", () => {
    expect(() =>
      evaluatePreloadModule("require('fs');", "a", (id) => {
        throw new Error(`blocked ${id}`);
      })
    ).toThrow(/blocked fs/);
  });
});

describe("PreloadPluginLoader", () => {
  it("evaluates and activates each preload plugin", async () => {
    delete testGlobals.__preloadTest;

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate(runtime) { globalThis.__preloadTest = runtime; }, engine: 'exported' };",
        ],
      ]),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();

    expect(loader.plugins[0].status).toBe("active");
    const runtime = testGlobals.__preloadTest as {
      registry: Registry;
      plugins: { keys(): string[]; load(id: string): Promise<unknown> };
    };
    expect(runtime.registry).toBeDefined();
    expect(runtime.plugins.keys()).toEqual(["a"]);
    await expect(runtime.plugins.load("a")).resolves.toMatchObject({ engine: "exported" });

    await loader.deactivateAll();
    expect(loader.plugins[0].status).toBe("pending");
  });

  it("keeps main-world handles when the plugin cleanup fails", async () => {
    const disposeMount = vi.fn();
    const mainWorld = {
      mount: vi.fn(() => ({ dispose: disposeMount })),
      expose: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate(runtime) { runtime.mainWorld.mount('demo', { ping() { return 1; } }); }, deactivate() { throw new Error('cleanup failed'); } };",
        ],
      ]),
      registry: createRegistry(),
      mainWorld,
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();
    await loader.deactivateAll();

    expect(disposeMount).not.toHaveBeenCalled();
  });

  it("disposes every main-world handle when all succeed", async () => {
    const disposeFirst = vi.fn();
    const disposeSecond = vi.fn();
    const mainWorld = {
      mount: vi
        .fn()
        .mockReturnValueOnce({ dispose: disposeFirst })
        .mockReturnValueOnce({ dispose: disposeSecond }),
      expose: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate(runtime) { runtime.mainWorld.mount('a', { ping() { return 1; } }); runtime.mainWorld.mount('b', { ping() { return 1; } }); } };",
        ],
      ]),
      registry: createRegistry(),
      mainWorld,
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();
    await loader.deactivateAll();

    expect(disposeFirst).toHaveBeenCalledOnce();
    expect(disposeSecond).toHaveBeenCalledOnce();
  });

  it("continues cleanup after one main-world handle fails", async () => {
    let locked = true;
    const disposeFirst = vi.fn(() => {
      if (locked) throw new Error("global is not deletable");
    });
    const disposeSecond = vi.fn();
    const mainWorld = {
      mount: vi
        .fn()
        .mockReturnValueOnce({ dispose: disposeFirst })
        .mockReturnValueOnce({ dispose: disposeSecond }),
      expose: vi.fn(() => ({ dispose: vi.fn() })),
    };

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate(runtime) { runtime.mainWorld.mount('a', { ping() { return 1; } }); runtime.mainWorld.mount('b', { ping() { return 1; } }); } };",
        ],
      ]),
      registry: createRegistry(),
      mainWorld,
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();
    await loader.deactivateAll();

    expect(disposeFirst).toHaveBeenCalledOnce();
    expect(disposeSecond).toHaveBeenCalledOnce();

    const retained = (
      loader as unknown as {
        mainWorldMounts: Map<string, Array<{ dispose(): void }>>;
      }
    ).mainWorldMounts.get("a");
    expect(retained).toHaveLength(1);
    expect(retained?.[0]?.dispose).toBe(disposeFirst);

    locked = false;
  });

  it("disposes main-world mounts and exposures with the plugin epoch", async () => {
    const disposeMount = vi.fn();
    const disposeExpose = vi.fn();
    const mainWorld = {
      mount: vi.fn(() => ({ dispose: disposeMount })),
      expose: vi.fn(() => ({ dispose: disposeExpose })),
    };

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate(runtime) { runtime.mainWorld.mount('demo', { ping() { return 1; } }); runtime.mainWorld.expose('demoGlobal', { ping() { return 1; } }); } };",
        ],
      ]),
      registry: createRegistry(),
      mainWorld,
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();
    expect(mainWorld.expose).toHaveBeenCalledWith("demoGlobal", expect.anything());

    await loader.deactivateAll();
    expect(disposeMount).toHaveBeenCalledOnce();
    expect(disposeExpose).toHaveBeenCalledOnce();
  });

  it("isolates a preload plugin that fails to export activate", async () => {
    const loader = new PreloadPluginLoader({
      sources: new Map([["bad", "module.exports = {};"]]),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    await loader.activateAll();

    expect(loader.plugins[0].status).toBe(PreloadPluginStatus.Failed);
    expect(loader.plugins[0].error).toBeInstanceOf(Error);
    expect(logger.error).toHaveBeenCalled();
  });

  it("adds and removes a plugin at runtime", async () => {
    const deactivate = vi.fn();
    let runtime: { plugins: { keys(): string[]; load(id: string): Promise<unknown> } } | undefined;
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({
        activate(pluginRuntime: typeof runtime) {
          runtime = pluginRuntime;
        },
        deactivate,
      }),
    });

    await loader.add("late", "ignored");
    expect(loader.plugins).toHaveLength(1);
    expect(loader.plugins[0]).toMatchObject({ id: "late", status: "active" });
    expect(runtime?.plugins.keys()).toEqual(["late"]);

    await loader.remove("late");
    expect(loader.plugins).toHaveLength(0);
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(runtime?.plugins.keys()).toEqual([]);
  });

  it("waits for an in-flight activation before removing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deactivate = vi.fn();
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({
        async activate() {
          await gate;
        },
        deactivate,
      }),
    });

    const adding = loader.add("slow", "ignored");
    const removing = loader.remove("slow");
    release();
    await Promise.all([adding, removing]);

    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(loader.plugins).toHaveLength(0);
  });

  it("fetches the source inside the serialized enable operation", async () => {
    const deactivate = vi.fn();
    const getSource = vi.fn(async () => "module.exports = {};");
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({ activate() {}, deactivate }),
    });

    const enabling = loader.enable("late", getSource);
    const disabling = loader.remove("late");
    await Promise.all([enabling, disabling]);

    expect(getSource).toHaveBeenCalledTimes(1);
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(loader.plugins).toHaveLength(0);
  });

  it("registers all plugins before activating any", async () => {
    delete testGlobals.__preloadCross;
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });
    loader.registerAll(
      new Map([
        [
          "a",
          'module.exports = { async activate(runtime) { globalThis.__preloadCross = await runtime.plugins.load("b"); } };',
        ],
        ["b", 'module.exports = { activate() {}, engine: "b" };'],
      ])
    );

    await loader.activateAll();

    expect(testGlobals.__preloadCross).toMatchObject({ engine: "b" });
    expect(loader.plugins.find((record) => record.id === "a")?.status).toBe("active");
  });

  it("shares one evaluation between activation and cross-plugin load", async () => {
    const evaluations = new Map<string, number>();
    let runtimeA: { plugins: { load(id: string): Promise<unknown> } } | undefined;
    let loadedByA: unknown;
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: (_source, id) => {
        evaluations.set(id, (evaluations.get(id) ?? 0) + 1);
        if (id === "b") return { activate() {}, engine: "b" };
        return {
          async activate(runtime: typeof runtimeA) {
            runtimeA = runtime;
            loadedByA = await runtime!.plugins.load("b");
          },
        };
      },
    });
    loader.registerAll(
      new Map([
        ["a", "ignored"],
        ["b", "ignored"],
      ])
    );

    await loader.activateAll();

    const moduleB = loader.plugins.find((record) => record.id === "b")?.module;
    expect(evaluations.get("b")).toBe(1);
    expect(loadedByA).toBe(moduleB);
    expect(loader.plugins.find((record) => record.id === "b")?.status).toBe(
      PreloadPluginStatus.Active
    );

    // Even if the evaluation cache is discarded, dependency loads still see
    // the instance owned by the active lifecycle.
    loader.start("b", async () => "ignored", { enabled: true, revision: 2 });
    await expect(runtimeA?.plugins.load("b")).resolves.toBe(moduleB);
    expect(evaluations.get("b")).toBe(1);
  });

  it("keeps a hung record until its load settles, then removes it", async () => {
    let release!: (source: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      activationTimeoutMs: 10,
      evaluate: () => ({ activate() {}, deactivate() {} }),
    });

    await loader.enable("slow", () => gate, { enabled: true, revision: 1 });
    await loader.remove("slow", { enabled: false, revision: 2 });

    // The source fetch is still running; a re-enable must not create a second
    // instance behind it.
    expect(loader.has("slow")).toBe(true);

    release("ignored");
    await vi.waitFor(() => expect(loader.has("slow")).toBe(false));
  });

  it("deactivates a partially activated preload module after activation throws", async () => {
    const deactivate = vi.fn();
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({
        async activate() {
          throw new Error("boom");
        },
        deactivate,
      }),
    });
    loader.registerAll(new Map([["partial", "ignored"]]));

    await loader.activateAll();

    expect(loader.plugins[0].status).toBe(PreloadPluginStatus.Failed);
    expect(deactivate).toHaveBeenCalledTimes(1);
  });

  it("reports lifecycle states with revisions", async () => {
    const statuses: Array<[string, string, number]> = [];
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({ activate() {}, deactivate() {} }),
      onStatus: (id, snapshot) =>
        statuses.push([id, snapshot.state.kind, snapshot.desired.revision]),
    });
    loader.registerAll(new Map([["a", "ignored"]]));

    await loader.activateAll();
    await loader.remove("a", { enabled: false, revision: 1 });

    const kinds = statuses.filter(([id]) => id === "a").map(([, kind]) => kind);
    expect(kinds[0]).toBe(LifecycleStateKind.Starting);
    expect(kinds).toContain(LifecycleStateKind.Running);
    expect(kinds.at(-1)).toBe(LifecycleStateKind.Stopped);
    expect(statuses.every(([, , revision]) => typeof revision === "number")).toBe(true);
  });

  it("does not delete a plugin re-enabled during cleanup", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deactivate = vi.fn(async () => {
      await gate;
    });
    const loader = new PreloadPluginLoader({
      sources: new Map(),
      registry: createRegistry(),
      evaluate: () => ({ activate() {}, deactivate }),
    });
    loader.registerAll(new Map([["a", "source"]]));
    await loader.activateAll();

    const removing = loader.remove("a");
    await vi.waitFor(() => expect(deactivate).toHaveBeenCalledTimes(1));
    const enabling = loader.enable("a", async () => "source");
    release();
    await Promise.all([removing, enabling]);

    expect(loader.plugins).toHaveLength(1);
    expect(loader.plugins[0].status).toBe("active");
  });

  it("drops the exports cache when re-enabled during cleanup", async () => {
    let releaseDeactivate!: () => void;
    const deactivateGate = new Promise<void>((resolve) => {
      releaseDeactivate = resolve;
    });
    delete testGlobals.__preloadFirst;
    delete testGlobals.__preloadSecond;
    delete testGlobals.__preloadBDeactivated;
    testGlobals.__preloadBDeactivate = async () => {
      testGlobals.__preloadBDeactivated = true;
      await deactivateGate;
    };

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          'module.exports = { async activate(runtime) { globalThis.__preloadFirst = (await runtime.plugins.load("b")).version; } };',
        ],
        [
          "b",
          "module.exports = { activate() {}, deactivate() { return globalThis.__preloadBDeactivate(); }, version: 1 };",
        ],
      ]),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });
    await loader.activateAll();
    expect(testGlobals.__preloadFirst).toBe(1);

    const removing = loader.remove("b");
    await vi.waitFor(() => expect(testGlobals.__preloadBDeactivated).toBe(true));
    const enabling = loader.enable(
      "b",
      async () => "module.exports = { activate() {}, version: 2 };"
    );
    const loading = loader.add(
      "c",
      'module.exports = { async activate(runtime) { globalThis.__preloadSecond = (await runtime.plugins.load("b")).version; } };'
    );

    releaseDeactivate();
    await Promise.all([removing, enabling, loading]);

    expect(testGlobals.__preloadFirst).toBe(1);
    expect(testGlobals.__preloadSecond).toBe(2);
    expect(loader.plugins.find((record) => record.id === "b")?.status).toBe("active");
  });

  it("applies a disable while another plugin is still activating", async () => {
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    delete testGlobals.__preloadAGateOff;
    testGlobals.__preloadBGate = bGate;

    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "a",
          "module.exports = { activate() {}, deactivate() { globalThis.__preloadAGateOff = true; } };",
        ],
        ["b", "module.exports = { async activate() { await globalThis.__preloadBGate; } };"],
      ]),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
    });

    loader.enableAll();
    await vi.waitFor(() =>
      expect(loader.plugins.find((record) => record.id === "a")?.status).toBe("active")
    );

    const removing = loader.remove("a");
    await vi.waitFor(() => expect(testGlobals.__preloadAGateOff).toBe(true));

    releaseB();
    await Promise.all([removing, loader.waitForAll()]);
  });

  it("runs beforeDeactivate before the module's deactivate", async () => {
    const order: string[] = [];
    (globalThis as { __preloadOrder?: string[] }).__preloadOrder = order;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loader = new PreloadPluginLoader({
      sources: new Map([
        [
          "p",
          "module.exports = { activate() {}, deactivate() { globalThis.__preloadOrder.push('deactivate'); } };",
        ],
      ]),
      registry: createRegistry(),
      evaluate: (source, id) => evaluatePreloadModule(source, id, () => ({})),
      beforeDeactivate: async () => {
        order.push("before");
        await gate;
        order.push("after-before");
      },
    });

    await loader.activateAll();
    const removing = loader.remove("p");
    await vi.waitFor(() => expect(order).toEqual(["before"]));
    release();
    await removing;

    expect(order).toEqual(["before", "after-before", "deactivate"]);
    expect(loader.plugins).toHaveLength(0);
  });

  it("drops a record after a hung cleanup finally stops", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loader = new PreloadPluginLoader({
      sources: new Map([["p", "ignored"]]),
      registry: createRegistry(),
      evaluate: () => ({ activate() {}, deactivate: () => gate }),
      activationTimeoutMs: 20,
    });

    await loader.activateAll();
    await loader.remove("p");

    expect(loader.plugins).toHaveLength(1);
    expect(loader.plugins[0]?.snapshot.state.kind).toBe(LifecycleStateKind.Hung);

    release();
    await vi.waitFor(() => expect(loader.plugins).toHaveLength(0));
  });
});
