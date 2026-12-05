import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserWindow, screen } from "electron";

/** Every TypeScript source file under `dir`, recursively. */
async function collectSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return collectSourceFiles(path);
      return entry.name.endsWith(".ts") ? [path] : [];
    })
  );
  return nested.flat();
}

/** The runtime shape of the fake window, used to drive events from tests. */
interface FakeWindowHandle {
  emit(event: string, ...args: unknown[]): void;
  destroyed: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  /** What the window was constructed with. */
  options: unknown;
}

const hoisted = vi.hoisted(() => {
  /**
   * Module-init registrations are captured in plain state rather than in mock
   * call history: Vitest clears every mock before each test, which would
   * otherwise wipe what `src/main/window/bootstrap.ts` registered on import.
   */
  const layerShellRefusedCallbacks: unknown[] = [];
  const appOnCalls: Array<[string, unknown]> = [];
  const whenReadyPromises: Promise<unknown>[] = [];

  return {
    platform: vi.fn(() => "linux" as NodeJS.Platform),
    desktop: vi.fn(() => 0),
    setInputRegion: vi.fn(() => true),
    setWindowLayerShell: vi.fn(() => true),
    transferWindowState: vi.fn(() => true),
    forgetWindowState: vi.fn(() => true),
    showFailure: null as Error | null,
    validateLayerShell: vi.fn(() => true),
    layerShellRefusedCallbacks,
    onLayerShellRefused: vi.fn((callback: unknown) => {
      layerShellRefusedCallbacks.push(callback);
    }),
    whenReadyPromises,
    whenReady: vi.fn(() => {
      const ready = Promise.resolve();
      whenReadyPromises.push(ready);
      return ready;
    }),
    /** Stands in for the native decoration of a managed title. */
    decorateTitle: vi.fn((id: string, title: string) => `#${id}#${title}`),
    layerShellVersion: vi.fn((): number | null => 5),
    /** Layer-shell policy registrations made by the time a window was built. */
    policyCallsAtConstruction: [] as number[],
    lifecycle: { state: 0 },
    shutdownFinalizers: [] as Array<{ name: string; run: () => void }>,
    drainWindowCallbacks: vi.fn(),
    placementPrepare: vi.fn((_windowId: string, _key: string, options: unknown) => options),
    placementBind: vi.fn(),
    placementSave: vi.fn(),
    placementRelease: vi.fn(),
    placementFlush: vi.fn(() => Promise.resolve()),
    appOnCalls,
    appOn: vi.fn((event: string, handler: unknown) => {
      appOnCalls.push([event, handler]);
    }),
  };
});

vi.mock("node:os", () => ({ default: { platform: hoisted.platform } }));

vi.mock("../../src/main/window/bindings", () => ({
  getCompositor: () => (hoisted.desktop() === 0 ? 1 : hoisted.desktop() === 1 ? 2 : 3),
  setInputRegion: hoisted.setInputRegion,
  setWindowLayerShell: hoisted.setWindowLayerShell,
  transferWindowState: hoisted.transferWindowState,
  forgetWindowState: hoisted.forgetWindowState,
  validateLayerShellOptions: hoisted.validateLayerShell,
  onLayerShellRoleRefused: hoisted.onLayerShellRefused,
  decorateWindowTitle: hoisted.decorateTitle,
  drainWindowCallbacks: hoisted.drainWindowCallbacks,
  layerShellVersion: hoisted.layerShellVersion,
}));

vi.mock("../../src/main/window/placement", () => ({
  getWindowPlacement: () => ({
    kind: "disabled",
    prepare: hoisted.placementPrepare,
    bind: hoisted.placementBind,
    save: hoisted.placementSave,
    release: hoisted.placementRelease,
    flush: hoisted.placementFlush,
  }),
}));

vi.mock("../../src/main/windows/mini-player", () => ({
  window: { hide: vi.fn(() => Promise.resolve()) },
}));

vi.mock("../../src/main/lifecycle", () => ({
  LifecycleState: {
    Starting: 0,
    MainWindowCreated: 1,
    MainWindowLoaded: 2,
    Started: 3,
    Quitting: 4,
  },
  get state() {
    return hoisted.lifecycle.state;
  },
  events: { on: vi.fn() },
  setLifecycleState: vi.fn(),
  registerShutdownFinalizer: (finalizer: { name: string; run: () => void }) => {
    hoisted.shutdownFinalizers.push(finalizer);
  },
}));

vi.mock("electron", () => {
  class FakeIpc {
    handle = vi.fn();
    on = vi.fn();
  }

  class FakeWebContents {
    ipc = new FakeIpc();
    setWindowOpenHandler = vi.fn();
    send = vi.fn();
    isDestroyed = vi.fn(() => false);
  }

  class FakeBrowserWindow {
    static nextId = 1;
    readonly id = FakeBrowserWindow.nextId++;
    title = "";
    destroyed = false;
    visible = false;
    webContents = new FakeWebContents();
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    constructor(readonly options: unknown) {
      const opts = (options ?? {}) as {
        x?: number;
        y?: number;
        width?: number;
        height?: number;
      };
      this.bounds = {
        x: opts.x ?? 0,
        y: opts.y ?? 0,
        width: opts.width ?? 0,
        height: opts.height ?? 0,
      };
      hoisted.policyCallsAtConstruction.push(hoisted.setWindowLayerShell.mock.calls.length);
    }

    bounds: { x: number; y: number; width: number; height: number };
    minimized = false;
    getBounds() {
      return { ...this.bounds };
    }
    getContentBounds = vi.fn(() => ({ ...this.bounds }));
    isMinimized = vi.fn(() => this.minimized);
    getNormalBounds() {
      return { ...this.bounds };
    }
    setBounds(next: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...next };
    }

    on(event: string, listener: (...args: unknown[]) => void) {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(listener);
      return this;
    }

    off(event: string, listener: (...args: unknown[]) => void) {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        this.off(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    emit(event: string, ...args: unknown[]) {
      for (const listener of Array.from(this.listeners.get(event) ?? [])) {
        listener(...args);
      }
    }

    isDestroyed() {
      return this.destroyed;
    }
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    setMaximumSize = vi.fn();
    setMinimumSize = vi.fn();
    setAlwaysOnTop = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadURL = vi.fn(() => Promise.resolve());

    setTitle(title: string) {
      this.title = title;
    }
    getNativeWindowHandle() {
      return Buffer.from([this.id, 0, 0, 0]);
    }
    show() {
      if (hoisted.showFailure) throw hoisted.showFailure;
      this.visible = true;
      this.emit("show");
    }
    showInactive() {
      if (hoisted.showFailure) throw hoisted.showFailure;
      this.visible = true;
      this.emit("show");
    }
    hide() {
      this.visible = false;
      this.emit("hide");
    }
    close() {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      this.emit("close", event);
      if (event.defaultPrevented) return;
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    }
  }

  return {
    app: { on: hoisted.appOn, whenReady: hoisted.whenReady },
    BrowserWindow: FakeBrowserWindow,
    screen: { getDisplayMatching: vi.fn(() => ({ scaleFactor: 1 })) },
    shell: { openExternal: vi.fn() },
  };
});

import {
  layerShellVersion,
  ManagedWindow,
  OnDemandWindow,
  switchWindowPolicy,
} from "../../src/main/window";
// Application-wide hooks live outside the barrel so the classes stay importable.
import "../../src/main/window/bootstrap";
import type { LayerShellOptions } from "../../src/main/window/bindings";
import type AppMenu from "../../src/main/menu";
import { MainWindow } from "../../src/main/windows/main";

const WAYLAND = 0;
const X11 = 1;

/**
 * Run a full collection and give its cleanup a chance to happen.
 *
 * V8 can enable GC from inside the process, so the suite does not need an
 * `--expose-gc` worker flag for the one test that has to observe a collection.
 * The repeated passes are what make it reliable: a single `gc()` does not
 * always finish the job, and the microtask drains let `FinalizationRegistry`
 * callbacks (which run after the collection) observe the result.
 */
async function settleGarbage(): Promise<void> {
  const gc = garbageCollector();
  for (let pass = 0; pass < 3; pass++) {
    gc();
    await delay(0);
  }
}

/**
 * A callable `gc()` without the `--expose-gc` process flag.
 *
 * Enabling the flag from inside the process and pulling `gc` out of a throwaway
 * context is the documented way to reach it at runtime; a worker started with
 * the flag also has `globalThis.gc` already, so that is preferred when present.
 */
function garbageCollector(): () => void {
  const exposed = (globalThis as { gc?: () => void }).gc;
  if (exposed) return exposed;

  v8.setFlagsFromString("--expose-gc");
  return vm.runInNewContext("gc") as () => void;
}

function asFake(wnd: BrowserWindow | null): FakeWindowHandle & BrowserWindow {
  if (!wnd) throw new Error("expected a bound window");
  return wnd as unknown as FakeWindowHandle & BrowserWindow;
}

/** The name the native layer knows the window by, from its bound window. */
function managedId(wnd: BrowserWindow): string {
  const managed = ManagedWindow.fromBrowserWindow(wnd);
  if (!managed) throw new Error("expected a managed window");
  return managed.id;
}

/**
 * Create a managed window and hand back only a weak reference to it.
 *
 * Keeping the creation in its own call frame is what makes a collection test
 * meaningful: once it returns, nothing in this frame holds the wrapper or the
 * window, exactly like the `chrome://gpu` and `winhelper.launchWindow` windows,
 * which no caller stores.
 */
function createUnheldWindow(): WeakRef<BrowserWindow> {
  const managed = new TestWindow();
  return new WeakRef(managed.window as BrowserWindow);
}

const regions = [{ x: 0, y: 0, width: 10, height: 10 }];

function fakeMenu() {
  const unsubscribe = vi.fn();
  const close = vi.fn();
  const on = vi.fn(() => unsubscribe);
  return { menu: { close, on } as unknown as AppMenu, close, unsubscribe };
}

class TestWindow extends ManagedWindow {
  constructor() {
    super();
    this.createBrowserWindow({});
  }

  /** Create another surface, the way a policy switch or a re-show would. */
  createSurface(): BrowserWindow {
    return this.createBrowserWindow({});
  }
}

class TestOnDemandWindow extends OnDemandWindow {
  createWindow(): BrowserWindow {
    return this.createBrowserWindow({});
  }
}

class SessionWindow extends ManagedWindow {
  constructor(key = "test") {
    super();
    this.useWindowSession(key);
    this.createBrowserWindow({ width: 100, height: 100 });
  }
}

beforeEach(() => {
  hoisted.showFailure = null;
  vi.useRealTimers();
  hoisted.platform.mockReturnValue("linux");
  hoisted.desktop.mockReturnValue(WAYLAND);
  hoisted.setInputRegion.mockReset();
  hoisted.setInputRegion.mockReturnValue(true);
  hoisted.setWindowLayerShell.mockReset();
  hoisted.setWindowLayerShell.mockReturnValue(true);
  hoisted.transferWindowState.mockReset();
  hoisted.transferWindowState.mockReturnValue(true);
  hoisted.forgetWindowState.mockReset();
  hoisted.forgetWindowState.mockReturnValue(true);
  hoisted.validateLayerShell.mockReset();
  hoisted.validateLayerShell.mockReturnValue(true);
  hoisted.decorateTitle.mockClear();
  hoisted.layerShellVersion.mockReset();
  hoisted.layerShellVersion.mockReturnValue(5);
  hoisted.policyCallsAtConstruction.length = 0;
  hoisted.lifecycle.state = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("window ownership", () => {
  it("retires callback reaping through the shared shutdown finalizer", () => {
    const finalizers = hoisted.shutdownFinalizers.filter(
      (entry) => entry.name === "window-callbacks"
    );
    expect(finalizers).toHaveLength(1);
    expect(hoisted.appOnCalls.some(([event]) => event === "will-quit")).toBe(false);
    const clear = vi.spyOn(globalThis, "clearInterval");
    hoisted.drainWindowCallbacks.mockClear();
    try {
      finalizers[0].run();
      expect(clear).toHaveBeenCalledOnce();
      expect(hoisted.drainWindowCallbacks).toHaveBeenCalledOnce();
    } finally {
      clear.mockRestore();
    }
  });

  it("prepares, binds and records placement for opted-in windows", () => {
    hoisted.placementPrepare.mockImplementation((_windowId, _key, options) => ({
      ...(options as Record<string, unknown>),
      x: 10,
      y: 20,
      width: 300,
      height: 200,
    }));

    const managed = new SessionWindow();
    const wnd = asFake(managed.window!);

    expect(hoisted.placementPrepare).toHaveBeenCalledWith(managed.id, "test", expect.anything());
    expect((wnd as unknown as { options: Record<string, unknown> }).options).toMatchObject({
      x: 10,
      y: 20,
      width: 300,
      height: 200,
    });
    expect(hoisted.placementBind).toHaveBeenCalledWith(managed.id, "test", wnd);

    wnd.emit("resize");
    expect(hoisted.placementSave).toHaveBeenCalledWith("test", wnd);

    wnd.emit("move");
    expect(hoisted.placementSave).toHaveBeenCalledTimes(2);

    wnd.destroy();
    expect(hoisted.placementRelease).toHaveBeenCalledWith(managed.id, "test");
  });

  it("constructs every BrowserWindow inside the wrapper", async () => {
    const src = join(import.meta.dirname, "../../src");
    const offenders: string[] = [];

    for (const file of await collectSourceFiles(src)) {
      if (file.endsWith(join("main", "window", "managed", "ManagedWindow.ts"))) continue;
      const text = await readFile(file, "utf8");
      if (/\bnew BrowserWindow\b/.test(text)) {
        offenders.push(file.slice(src.length));
      }
    }

    expect(offenders).toEqual([]);
  });

  it("wires the window hooks from the entrypoint", async () => {
    // Importing the barrel is side-effect free, so the application hooks are
    // only registered because the entrypoint imports the bootstrap module.
    const entry = await readFile(join(import.meta.dirname, "../../src/main.ts"), "utf8");

    expect(entry).toMatch(/^import "\.\/main\/window\/bootstrap";$/m);
  });

  it("does not touch the settings emitter while the module is evaluated", async () => {
    // `settings.events` only exists after `settings.initialize()`, and these
    // modules are imported before that runs. Subscribing at module scope would
    // throw on startup, so registration has to happen from the startup path.
    const src = join(import.meta.dirname, "../../src");
    const offenders: string[] = [];

    for (const name of ["mini-player.ts", "desktop-lyrics.ts"]) {
      const text = await readFile(join(src, "main", "windows", name), "utf8");
      for (const [index, line] of text.split("\n").entries()) {
        if (/^(?:settingsEvents|settings\.events)\.on\(/.test(line)) {
          offenders.push(`${name}:${index + 1}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("ManagedWindow menu ownership", () => {
  it("detaches old geometry listeners when rebinding the managed window", () => {
    const managed = new TestWindow();
    const old = asFake(managed.window);
    managed.createSurface();
    const menu = fakeMenu();
    managed.setMenu(menu.menu);
    for (const event of [
      "resize",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
    ]) {
      old.emit(event);
    }
    expect(menu.close).not.toHaveBeenCalled();
    expect(managed.getData("menu")).toBe(menu.menu);
    asFake(managed.window).emit("resize");
    expect(menu.close).toHaveBeenCalledOnce();
    managed.destroy();
    old.destroy();
  });

  it.each(["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"])(
    "closes only its parent's menu on %s and tolerates repeated geometry events",
    (event) => {
      const first = new TestWindow();
      const second = new TestWindow();
      const a = fakeMenu();
      const b = fakeMenu();
      first.setMenu(a.menu);
      second.setMenu(b.menu);
      (first.window as unknown as FakeWindowHandle).emit(event);
      (first.window as unknown as FakeWindowHandle).emit("resize");
      expect(a.close).toHaveBeenCalledOnce();
      expect(a.unsubscribe).toHaveBeenCalledOnce();
      expect(first.getData("menu")).toBeUndefined();
      expect(b.close).not.toHaveBeenCalled();
      expect(second.getData("menu")).toBe(b.menu);
      first.destroy();
      second.destroy();
    }
  );

  it("keeps different windows' menu lifetimes separate", () => {
    const first = new TestWindow();
    const second = new TestWindow();
    const a = fakeMenu();
    const b = fakeMenu();
    first.setMenu(a.menu);
    second.setMenu(b.menu);
    asFake(first.window).destroy();
    expect(a.close).toHaveBeenCalledOnce();
    expect(a.unsubscribe).toHaveBeenCalledOnce();
    expect(b.close).not.toHaveBeenCalled();
    expect(second.getData("menu")).toBe(b.menu);
  });

  it("closes the menu when its parent is hidden", () => {
    const managed = new TestWindow();
    const menu = fakeMenu();
    managed.setMenu(menu.menu);
    void managed.hide();
    expect(menu.close).toHaveBeenCalledOnce();
    expect(managed.getData("menu")).toBeUndefined();
  });

  it("does not carry a popup over to a replacement surface", () => {
    const managed = new TestWindow();
    const next = new TestWindow();
    const menu = fakeMenu();
    managed.setMenu(menu.menu);
    managed.transferStateTo(next);
    expect(menu.close).toHaveBeenCalledOnce();
    expect(next.getData("menu")).toBeUndefined();
  });
});

describe("ManagedWindow lifetime", () => {
  it("resolves from a live window and releases it when it closes", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    expect(ManagedWindow.fromBrowserWindow(wnd)).toBe(managed);

    wnd.destroy();

    expect(wnd.destroyed).toBe(true);
    expect(managed.window).toBeNull();
    expect(ManagedWindow.fromBrowserWindow(wnd)).toBeUndefined();
  });

  it("keeps a bound window alive when nothing else holds it", async () => {
    // Electron collects a window once no JavaScript reference to it remains, and
    // a collected window closes. Nothing holds the `chrome://gpu` info window or
    // a `winhelper.launchWindow` window, so the binding itself has to be the
    // strong root. Built in a helper so that no local variable of this test
    // keeps either object alive: only the registry may.
    const windowRef = createUnheldWindow();
    expect(windowRef.deref()).toBeDefined();

    await settleGarbage();

    expect(windowRef.deref()).toBeDefined();

    // Releasing the binding is what lets the window go.
    const managed = ManagedWindow.fromBrowserWindow(windowRef.deref() as BrowserWindow);
    expect(managed).toBeDefined();
    managed?.destroy();
    expect(ManagedWindow.fromBrowserWindow(windowRef.deref() as BrowserWindow)).toBeUndefined();
  });

  it("emits unbind exactly once when the window closes", async () => {
    const managed = new TestWindow();
    const unbind = vi.fn();
    managed.on("unbind", unbind);
    const wnd = asFake(managed.window);

    wnd.destroy();
    wnd.destroy();
    // Emittery delivers its events in a later microtask.
    await new Promise((resolve) => setImmediate(resolve));

    expect(unbind).toHaveBeenCalledTimes(1);
  });

  it("does not wrap a window it created a second time", async () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);
    const handler = hoisted.appOnCalls.find(
      ([event]) => event === "browser-window-created"
    )?.[1] as (event: unknown, wnd: unknown) => void;

    expect(handler).toBeTypeOf("function");
    handler({}, wnd);
    await new Promise((resolve) => setImmediate(resolve));

    expect(ManagedWindow.fromBrowserWindow(wnd)).toBe(managed);
  });

  it.each(["managed", "external"] as const)(
    "does not bind a destroyed %s window during deferred registration",
    async (kind) => {
      const managed = kind === "managed" ? new TestWindow() : null;
      const wnd = managed ? asFake(managed.window) : asFake(new BrowserWindow({}));
      const handler = hoisted.appOnCalls.find(
        ([event]) => event === "browser-window-created"
      )?.[1] as (event: unknown, wnd: unknown) => void;
      const on = vi.spyOn(wnd, "on");

      handler({}, wnd);
      wnd.destroy();
      on.mockClear();
      await new Promise((resolve) => setImmediate(resolve));

      expect(ManagedWindow.fromBrowserWindow(wnd)).toBeUndefined();
      expect(on).not.toHaveBeenCalled();
      if (managed) expect(managed.window).toBeNull();
    }
  );

  it("still binds a live external window through deferred registration", async () => {
    const wnd = new BrowserWindow({});
    const handler = hoisted.appOnCalls.find(
      ([event]) => event === "browser-window-created"
    )?.[1] as (event: unknown, wnd: unknown) => void;

    handler({}, wnd);
    await new Promise((resolve) => setImmediate(resolve));

    const managed = ManagedWindow.fromBrowserWindow(wnd);
    expect(managed?.window).toBe(wnd);
    wnd.destroy();
    expect(managed?.window).toBeNull();
  });
});

describe("ManagedWindow close policy", () => {
  it("lets a default window close", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    wnd.close();

    expect(wnd.destroyed).toBe(true);
    expect(managed.window).toBeNull();
  });

  it("holds back a close the application wants to handle", () => {
    const notify = vi.fn();
    class ApprovingWindow extends ManagedWindow {
      constructor() {
        super();
        this.requestCloseApproval(notify);
        this.createBrowserWindow({});
      }
    }
    const managed = new ApprovingWindow();
    const wnd = asFake(managed.window);

    wnd.close();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(wnd.destroyed).toBe(false);
    expect(managed.window).toBe(wnd);
  });

  it("closes anyway while the application is quitting", () => {
    const notify = vi.fn();
    class ApprovingWindow extends ManagedWindow {
      constructor() {
        super();
        this.requestCloseApproval(notify);
        this.createBrowserWindow({});
      }
    }
    const managed = new ApprovingWindow();
    const wnd = asFake(managed.window);
    hoisted.lifecycle.state = 4; // LifecycleState.Quitting

    wnd.close();

    expect(notify).not.toHaveBeenCalled();
    expect(wnd.destroyed).toBe(true);
  });

  it("closes an on-demand window that is being dismissed", () => {
    const managed = new TestOnDemandWindow();
    void managed.show();
    const wnd = asFake(managed.window);
    wnd.emit("ready-to-show");

    managed.hide();

    expect(wnd.destroyed).toBe(true);
    expect(managed.window).toBeNull();
  });
});

describe("ManagedWindow native state", () => {
  it("records the input region against the window id and lets the native layer own it", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    expect(managed.setWindowInputRegion(regions)).toBe(true);
    expect(hoisted.setInputRegion).toHaveBeenCalledTimes(1);
    expect(hoisted.setInputRegion).toHaveBeenLastCalledWith(managedId(wnd), [
      { x: 0, y: 0, w: 10, h: 10 },
    ]);

    // Wayland applies the recorded region when the id names a surface, so a
    // show does not re-send it.
    wnd.emit("show");

    expect(hoisted.setInputRegion).toHaveBeenCalledTimes(1);
  });

  it("clears the input region immediately when it was cleared explicitly", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    managed.setWindowInputRegion([]);
    wnd.emit("show");

    expect(hoisted.setInputRegion).toHaveBeenCalledTimes(1);
    expect(hoisted.setInputRegion).toHaveBeenLastCalledWith(managedId(wnd), null);
  });

  it("applies the input region once on X11, without a show re-send", () => {
    hoisted.desktop.mockReturnValue(X11);
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    expect(managed.setWindowInputRegion(regions)).toBe(true);
    expect(hoisted.setInputRegion).toHaveBeenCalledTimes(1);
    expect(hoisted.setInputRegion).toHaveBeenLastCalledWith(expect.any(Buffer), [
      { x: 0, y: 0, w: 10, h: 10 },
    ]);

    // The handle is valid by the time the renderer asks, so a show adds
    // nothing; a replacement page re-sends its own region on mount.
    wnd.emit("show");

    expect(hoisted.setInputRegion).toHaveBeenCalledTimes(1);
  });

  it("forwards the native result, which reports that the region was recorded", () => {
    hoisted.setInputRegion.mockReturnValue(false);
    const managed = new TestWindow();

    expect(managed.setWindowInputRegion(regions)).toBe(false);
  });
});

describe("OnDemandWindow recreation", () => {
  it("keeps the recorded input region across window recreation", async () => {
    const managed = new TestOnDemandWindow();
    const firstShow = managed.show();
    const first = asFake(managed.window);
    managed.setWindowInputRegion(regions);
    first.emit("ready-to-show");
    await firstShow;

    expect(hoisted.setInputRegion).toHaveBeenLastCalledWith(managedId(first), [
      { x: 0, y: 0, w: 10, h: 10 },
    ]);

    managed.hide();
    expect(managed.window).toBeNull();

    hoisted.setInputRegion.mockClear();
    const secondShow = managed.show();
    const second = asFake(managed.window);
    second.emit("ready-to-show");
    await secondShow;

    expect(second).not.toBe(first);
    expect(second.id).not.toBe(first.id);
    // The wrapper keeps its id, so the native layer still holds the region and
    // applies it to the replacement surface; nothing is re-sent from here.
    expect(managed.window).not.toBeNull();
    expect(hoisted.setInputRegion).not.toHaveBeenCalled();
  });
});

describe("OnDemandWindow hiding", () => {
  /** Show the window and return its live surface. */
  async function showOnDemand(managed: TestOnDemandWindow) {
    const show = managed.show();
    const wnd = asFake(managed.window);
    wnd.emit("ready-to-show");
    await show;
    return wnd;
  }

  it("destroys and unbinds when it hides itself normally", async () => {
    const managed = new TestOnDemandWindow();
    const wnd = await showOnDemand(managed);

    // A raw hide still goes through the wrapper: the window is dismissed.
    wnd.hide();

    expect(wnd.destroyed).toBe(true);
    expect(managed.window).toBeNull();
  });

  it("stays bound while the app is quitting", async () => {
    const managed = new TestOnDemandWindow();
    const wnd = await showOnDemand(managed);

    hoisted.lifecycle.state = 4; // LifecycleState.Quitting
    wnd.hide();

    // The window is only off screen: a shutdown task may still need its
    // renderer, so it must not be destroyed or unbound.
    expect(wnd.destroyed).toBe(false);
    expect(managed.window).toBe(wnd);
  });
});

describe("switchWindowPolicy", () => {
  it("dismisses the old window and moves the recorded state", () => {
    const managed = new TestWindow();
    const previous = asFake(managed.window);
    managed.setData("name", "test_window");
    managed.setMinimumSize(320, 200);
    managed.setWindowInputRegion(regions);

    const next = switchWindowPolicy(managed, () => new TestWindow());
    const replacement = asFake(next.window);

    expect(previous.destroyed).toBe(true);
    expect(replacement).not.toBe(previous);
    expect(next.getData("name")).toBe("test_window");
    expect(next.getData("minimumSize")).toEqual({ x: 320, y: 200 });
    // The discarded wrapper keeps nothing, so `fromName` cannot find it.
    expect(managed.getData("name")).toBeUndefined();
    expect(ManagedWindow.fromName("test_window")).toBe(next);
  });

  it("re-keys the native state for the replacement", () => {
    const managed = new TestWindow();
    managed.setWindowInputRegion(regions);
    hoisted.transferWindowState.mockClear();

    const next = switchWindowPolicy(managed, () => new TestWindow());

    expect(hoisted.transferWindowState).toHaveBeenCalledWith(managed.id, next.id);
  });

  it("keeps a visible window visible after the switch", () => {
    const managed = new TestWindow();
    asFake(managed.window).show();

    const next = switchWindowPolicy(managed, () => new TestWindow());

    expect(asFake(next.window).isVisible()).toBe(true);
  });

  it("leaves a hidden window to the new policy", () => {
    const managed = new TestWindow();

    const next = switchWindowPolicy(managed, () => new TestOnDemandWindow());

    // On-demand starts dismissed: no window until `show()`.
    expect(next).toBeInstanceOf(TestOnDemandWindow);
    expect(next.window).toBeNull();
  });

  it("recreates a visible on-demand window under the new policy", () => {
    const managed = new TestWindow();
    const previous = asFake(managed.window);
    previous.show();
    managed.setWindowInputRegion(regions);

    const next = switchWindowPolicy(managed, () => new TestOnDemandWindow());
    const recreated = asFake(next.window);

    expect(previous.destroyed).toBe(true);
    expect(recreated).not.toBe(previous);
    expect(hoisted.transferWindowState).toHaveBeenCalledWith(managed.id, next.id);

    recreated.emit("ready-to-show");
    expect(recreated.isVisible()).toBe(true);
  });

  it("keeps the position and size the window had", () => {
    const managed = new TestWindow();
    asFake(managed.window).setBounds({
      x: 40,
      y: 60,
      width: 500,
      height: 300,
    });

    const next = switchWindowPolicy(managed, () => new TestWindow());

    expect(asFake(next.window).getBounds()).toEqual({
      x: 40,
      y: 60,
      width: 500,
      height: 300,
    });
  });

  it("applies the moved state to a replacement that already exists", () => {
    const managed = new TestWindow();
    managed.setMinimumSize(320, 200);
    managed.setAlwaysOnTop(true);

    const next = switchWindowPolicy(managed, () => new TestWindow());
    const replacement = asFake(next.window);

    expect(replacement.setMinimumSize).toHaveBeenCalledWith(320, 200);
    expect(replacement.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });

  it("shows the replacement of a window that was still waiting to appear", () => {
    const managed = new TestOnDemandWindow();
    void managed.show();
    expect(asFake(managed.window).isVisible()).toBe(false);

    const next = switchWindowPolicy(managed, () => new TestWindow());

    expect(asFake(next.window).isVisible()).toBe(true);
  });
});

describe("ManagedWindow layer shell", () => {
  const options: LayerShellOptions = {
    namespace: "open-orpheus-test",
    layer: "Overlay",
    anchorTop: true,
    anchorBottom: true,
    anchorLeft: true,
    anchorRight: true,
  };

  it("registers the policy before the window is built", () => {
    class LayerWindow extends ManagedWindow {
      constructor() {
        super();
        this.setLayerShell(options);
        this.createBrowserWindow({});
      }
    }

    const managed = new LayerWindow();

    expect(managed.window).not.toBeNull();
    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, options);
    expect(hoisted.policyCallsAtConstruction.at(-1)).toBeGreaterThan(0);
  });

  it("registers immediately and does not depend on a show", () => {
    const managed = new TestWindow();
    hoisted.setWindowLayerShell.mockClear();

    expect(managed.setLayerShell(options)).toBe(true);
    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, options);

    // The native layer applies the policy when the surface takes its role, so
    // a show registers nothing extra.
    hoisted.setWindowLayerShell.mockClear();
    void managed.show();
    void managed.hide();

    expect(hoisted.setWindowLayerShell).not.toHaveBeenCalled();
  });

  it("withdraws the policy with null", () => {
    const managed = new TestWindow();
    managed.setLayerShell(options);
    hoisted.setWindowLayerShell.mockClear();

    expect(managed.setLayerShell(null)).toBe(true);

    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, null);
  });

  it("releases the native state of a wrapper that is discarded", () => {
    const managed = new TestWindow();
    hoisted.forgetWindowState.mockClear();

    managed.releaseNativeState();

    expect(hoisted.forgetWindowState).toHaveBeenCalledWith(managed.id);
  });

  it("surfaces a refused layer-shell role for its window", async () => {
    // The listener is registered once the app is ready.
    await hoisted.whenReadyPromises.at(-1);
    const managed = new TestWindow();
    managed.setLayerShell(options);
    const refused = managed.once("layerShellRefused");
    const reportRoleRefused = hoisted.layerShellRefusedCallbacks.at(-1) as (
      windowId: string
    ) => void;
    expect(reportRoleRefused).toBeTypeOf("function");

    // The native layer reports the managed id, not Electron's.
    reportRoleRefused(managed.id);

    // Emittery v2 hands listeners `{ name, data }`.
    const event = await refused;
    expect(event.name).toBe("layerShellRefused");
    expect(event.data).toBe(managed.window);
  });

  it("registers once for an on-demand window's first surface", () => {
    class OnDemandLayerWindow extends TestOnDemandWindow {
      constructor() {
        super();
        this.setLayerShell(options);
      }
    }

    const managed = new OnDemandLayerWindow();
    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, options);

    hoisted.setWindowLayerShell.mockClear();
    void managed.show();
    // The window is created hidden and shown once it can be displayed.
    asFake(managed.window).emit("ready-to-show");

    // The policy was registered ahead of the surface; showing adds nothing.
    expect(hoisted.setWindowLayerShell).not.toHaveBeenCalled();
    expect(asFake(managed.window).isVisible()).toBe(true);
  });

  it("leaves an ordinary window's policy unregistered", () => {
    const layer = new TestWindow();
    layer.setLayerShell(options);
    hoisted.setWindowLayerShell.mockClear();

    const ordinary = new TestWindow();

    expect(ordinary.window).not.toBeNull();
    expect(hoisted.setWindowLayerShell).not.toHaveBeenCalled();
  });

  it("re-keys the policy for the replacement on a policy switch", () => {
    const managed = new TestWindow();
    managed.setLayerShell(options);
    hoisted.transferWindowState.mockClear();

    const next = switchWindowPolicy(managed, () => new TestWindow());

    expect(hoisted.transferWindowState).toHaveBeenCalledWith(managed.id, next.id);
  });

  it("reports options it cannot send but still registers them", () => {
    hoisted.validateLayerShell.mockReturnValue(false);
    const managed = new TestWindow();
    hoisted.setWindowLayerShell.mockClear();

    expect(managed.setLayerShell(options)).toBe(false);
    // The policy is registered so it can apply if the compositor later takes it.
    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, options);
  });

  it("refuses when the compositor has no layer shell", () => {
    hoisted.layerShellVersion.mockReturnValue(null);
    const managed = new TestWindow();
    hoisted.setWindowLayerShell.mockClear();

    expect(managed.setLayerShell(options)).toBe(false);
    expect(hoisted.setWindowLayerShell).toHaveBeenCalledWith(managed.id, options);
  });

  it("does not touch native state off Wayland", () => {
    hoisted.desktop.mockReturnValue(X11);
    const managed = new TestWindow();

    expect(managed.setLayerShell(options)).toBe(false);
    expect(hoisted.setWindowLayerShell).not.toHaveBeenCalled();

    expect(managed.setLayerShell(null)).toBe(true);
    expect(hoisted.setWindowLayerShell).not.toHaveBeenCalled();
  });

  it("reports the layer-shell version only on Wayland", () => {
    expect(layerShellVersion()).toBe(5);

    hoisted.desktop.mockReturnValue(X11);

    expect(layerShellVersion()).toBeNull();
  });
});

describe("ManagedWindow title", () => {
  it("owns the title and writes the managed id into it", () => {
    class TitledWindow extends ManagedWindow {
      constructor() {
        super();
        this.createBrowserWindow({ title: "Real Title" });
      }
    }

    const managed = new TitledWindow();
    const wnd = asFake(managed.window);

    // The initial native role must already carry the managed id.
    expect((wnd.options as { title?: string }).title).toBe(
      hoisted.decorateTitle(managed.id, "Real Title")
    );
    expect(managed.title).toBe("Real Title");
    expect(wnd.title).toBe(hoisted.decorateTitle(managed.id, "Real Title"));
  });

  it("writes the managed id again on every title change", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);

    managed.setTitle("From the app");

    expect(managed.title).toBe("From the app");
    expect(wnd.title).toBe(hoisted.decorateTitle(managed.id, "From the app"));
  });

  it("takes the page title instead of letting the page write it", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);
    const event = { preventDefault: vi.fn() };

    wnd.emit("page-title-updated", event, "From the page");

    expect(event.preventDefault).toHaveBeenCalled();
    expect(managed.title).toBe("From the page");
    expect(wnd.title).toBe(hoisted.decorateTitle(managed.id, "From the page"));
  });

  it("ignores its own write coming back from the page", () => {
    const managed = new TestWindow();
    const wnd = asFake(managed.window);
    managed.setTitle("Once");
    const written = wnd.title;
    const event = { preventDefault: vi.fn() };

    wnd.emit("page-title-updated", event, written);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(managed.title).toBe("Once");
    expect(wnd.title).toBe(written);
  });

  it("writes the bare title where nothing strips the id", () => {
    hoisted.desktop.mockReturnValue(X11);
    const managed = new TestWindow();

    managed.setTitle("Plain");

    expect(managed.title).toBe("Plain");
    expect(asFake(managed.window).title).toBe("Plain");
    expect(hoisted.decorateTitle).not.toHaveBeenCalled();
  });

  it("leaves the page title alone where nothing decorates it", () => {
    hoisted.desktop.mockReturnValue(X11);
    const managed = new TestWindow();
    const wnd = asFake(managed.window);
    managed.setTitle("From the app");
    const event = { preventDefault: vi.fn() };

    wnd.emit("page-title-updated", event, "From the page");

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(wnd.title).toBe("From the app");
  });

  it("finds a window by the id the native layer reports", () => {
    const managed = new TestWindow();

    expect(ManagedWindow.fromId(managed.id)).toBe(managed);
    expect(ManagedWindow.fromId("not-a-window")).toBeUndefined();
  });

  it("carries the title to a replacement window", () => {
    const managed = new TestWindow();
    managed.setTitle("Kept");
    const next = new TestWindow();

    managed.transferStateTo(next);

    expect(next.title).toBe("Kept");
    expect(asFake(next.window).title).toBe(hoisted.decorateTitle(next.id, "Kept"));
  });
});

describe("MainWindow size reporting", () => {
  function createMainWindow() {
    const main = new MainWindow();
    const wnd = asFake(main.window);
    wnd.bounds = { x: 0, y: 0, width: 1254, height: 762 };
    const send = wnd.webContents.send as unknown as ReturnType<typeof vi.fn>;
    send.mockClear();
    return { main, wnd, send };
  }

  it("reports the state when a maximized window is restored", () => {
    const { main, wnd, send } = createMainWindow();

    wnd.emit("unmaximize");

    expect(send.mock.calls).toEqual([
      [
        "channel.call",
        "winhelper.onsizeWindowDone",
        { top: 0, left: 0, right: 1254, bottom: 762, deviceScaleFactor: 1 },
      ],
      ["channel.call", "winhelper.onSizeStatus", "restore", 1254, 762, 1],
    ]);
    // The size sync comes first so the page validates the status against the
    // size it was just given, and both messages share one measurement.
    expect(wnd.getContentBounds).toHaveBeenCalledTimes(1);
    main.destroy();
  });

  it("reports physical pixels at a fractional scale factor", () => {
    vi.mocked(screen.getDisplayMatching).mockReturnValueOnce({ scaleFactor: 1.25 } as never);
    const { main, wnd, send } = createMainWindow();

    wnd.emit("unmaximize");

    expect(send.mock.calls).toEqual([
      [
        "channel.call",
        "winhelper.onsizeWindowDone",
        { top: 0, left: 0, right: 1567.5, bottom: 952.5, deviceScaleFactor: 1.25 },
      ],
      ["channel.call", "winhelper.onSizeStatus", "restore", 1567.5, 952.5, 1.25],
    ]);
    main.destroy();
  });

  it("reports on resized where the platform emits it", () => {
    hoisted.platform.mockReturnValue("win32");
    const { main, wnd, send } = createMainWindow();

    wnd.emit("resized");

    expect(send).toHaveBeenCalledTimes(2);
    main.destroy();
  });

  it("does not report on every resize tick on Linux, only at resize end", () => {
    vi.useFakeTimers();
    const { main, wnd, send } = createMainWindow();

    wnd.emit("resize");
    expect(send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(send).toHaveBeenCalledTimes(2);
    main.destroy();
  });
});
