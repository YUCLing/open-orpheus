import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserWindow } from "electron";

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  child: vi.fn(),
  openExternal: vi.fn(),
  windows: [] as FakeWindowEntry[],
  webContents: [] as FakeWebContents[],
  appListeners: new Map<string, (...args: unknown[]) => void>(),
  ipcListeners: new Map<string, (event: FakeIpcEvent) => void>(),
  defaultSession: null as FakeSession | null,
  otherSession: null as FakeSession | null,
}));

interface FakeIpcEvent {
  sender: FakeWebContents;
  senderFrame: unknown;
  returnValue: unknown;
}

interface FakeSession {
  name: string;
  registerPreloadScript: ReturnType<typeof vi.fn>;
  unregisterPreloadScript: ReturnType<typeof vi.fn>;
}

interface FakeWebContents {
  id: number;
  mainFrame: object;
  session: FakeSession;
  url: string;
  destroyed: boolean;
  ipc: {
    listeners: Map<string, (event: { sender: unknown; senderFrame: unknown }) => void>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
  };
  listeners: Map<string, (...args: unknown[]) => void>;
  reload: ReturnType<typeof vi.fn>;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  isDestroyed(): boolean;
  getURL(): string;
  emit(event: string, ...args: unknown[]): void;
  destroy(): void;
}

interface FakeWindow {
  webContents: FakeWebContents;
  listeners: Map<string, (...args: unknown[]) => void>;
  destroyed: boolean;
  minimized: boolean;
  loadFile: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  isDestroyed: ReturnType<typeof vi.fn>;
  isMinimized: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setAutoHideMenuBar: ReturnType<typeof vi.fn>;
  setMenuBarVisibility: ReturnType<typeof vi.fn>;
}

interface FakeWindowEntry {
  options: { webPreferences?: Record<string, unknown> };
  window: FakeWindow;
}

vi.mock("electron", () => {
  let nextWebContentsId = 1;

  class FakeWebContentsImpl implements FakeWebContents {
    readonly id = nextWebContentsId++;
    readonly mainFrame = {};
    readonly ipc = {
      listeners: new Map<string, (event: { sender: unknown; senderFrame: unknown }) => void>(),
      on: vi.fn(
        (channel: string, listener: (event: { sender: unknown; senderFrame: unknown }) => void) => {
          this.ipc.listeners.set(channel, listener);
        }
      ),
      off: vi.fn((channel: string) => {
        this.ipc.listeners.delete(channel);
      }),
    };
    readonly listeners = new Map<string, (...args: unknown[]) => void>();
    session: FakeSession = mocks.defaultSession!;
    url = "about:blank";
    destroyed = false;
    reload = vi.fn();
    setWindowOpenHandler = vi.fn();
    on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, listener);
    });
    off = vi.fn((event: string) => {
      this.listeners.delete(event);
    });

    constructor() {
      mocks.webContents.push(this);
    }

    isDestroyed() {
      return this.destroyed;
    }

    getURL() {
      return this.url;
    }

    emit(event: string, ...args: unknown[]) {
      this.listeners.get(event)?.(...args);
    }

    destroy() {
      this.destroyed = true;
      this.emit("destroyed");
    }
  }

  class FakeBrowserWindowImpl implements FakeWindow {
    readonly webContents: FakeWebContents;
    readonly listeners = new Map<string, (...args: unknown[]) => void>();
    destroyed = false;
    minimized = false;
    loadFile = vi.fn(async () => undefined);
    once = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, listener);
    });
    on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, listener);
    });
    isDestroyed = vi.fn(() => this.destroyed);
    isMinimized = vi.fn(() => this.minimized);
    show = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    setAutoHideMenuBar = vi.fn();
    setMenuBarVisibility = vi.fn();
    close = vi.fn(() => {
      this.destroyed = true;
      this.listeners.get("closed")?.();
    });

    constructor(options: unknown) {
      this.webContents = new FakeWebContentsImpl();
      mocks.windows.push({
        options: options as FakeWindowEntry["options"],
        window: this as unknown as FakeWindow,
      });
      mocks.appListeners.get("web-contents-created")?.({}, this.webContents);
    }
  }

  return {
    BrowserWindow: FakeBrowserWindowImpl,
    app: {
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        mocks.appListeners.set(event, listener);
      }),
      off: vi.fn((event: string) => {
        mocks.appListeners.delete(event);
      }),
    },
    ipcMain: {
      on: vi.fn((channel: string, listener: (event: FakeIpcEvent) => void) => {
        mocks.ipcListeners.set(channel, listener);
      }),
      off: vi.fn((channel: string) => {
        mocks.ipcListeners.delete(channel);
      }),
    },
    session: {
      get defaultSession() {
        return mocks.defaultSession!;
      },
    },
    shell: { openExternal: mocks.openExternal },
    webContents: {
      getAllWebContents: vi.fn(() => mocks.webContents.filter((contents) => !contents.destroyed)),
    },
  };
});

import { DEVTOOLS_PORT_CHANNEL } from "./shared";
import { activate, deactivate } from "./index";

function createSession(name: string): FakeSession {
  const session = {
    name,
    registerPreloadScript: vi.fn(() => `preload-${name}`),
    unregisterPreloadScript: vi.fn(),
  };
  return session;
}

/** Create an existing window with the given top-level page URL. */
function createWindow(url: string, session: FakeSession = mocks.defaultSession!): FakeWindowEntry {
  new (BrowserWindow as unknown as new (options?: unknown) => FakeWindow)();
  const entry = mocks.windows[mocks.windows.length - 1];
  entry.window.webContents.url = url;
  entry.window.webContents.session = session;
  return entry;
}

/** Simulate the host notifying a newly created window. */
function createWindowInApp(
  url: string,
  session: FakeSession = mocks.defaultSession!
): FakeWindowEntry {
  const entry = createWindow(url, session);
  mocks.appListeners.get("web-contents-created")?.({}, entry.window.webContents);
  return entry;
}

async function activatePlugin(mainWindow: FakeWindow | null): Promise<void> {
  const load = vi.fn(async (key: string) => {
    if (key === "@main/logger") return { default: { child: mocks.child } };
    if (key === "@main/window/index") return { mainWindow };
    throw new Error(`unexpected registry key: ${key}`);
  });
  const runtime = { registry: { load } } as unknown as Parameters<typeof activate>[0];
  await activate(runtime);
}

function portRequest(contents: FakeWebContents, frame: unknown = contents.mainFrame): unknown {
  const event: FakeIpcEvent = { sender: contents, senderFrame: frame, returnValue: null };
  mocks.ipcListeners.get(DEVTOOLS_PORT_CHANNEL)?.(event);
  return event.returnValue;
}

function keyDown(
  key: string,
  modifiers: Partial<{
    type: string;
    shift: boolean;
    control: boolean;
    alt: boolean;
    meta: boolean;
  }> = {}
): unknown {
  return {
    type: "keyDown",
    key,
    code: key,
    isAutoRepeat: false,
    isComposing: false,
    shift: false,
    control: false,
    alt: false,
    meta: false,
    location: 0,
    modifiers: [],
    ...modifiers,
  };
}

beforeEach(async () => {
  await deactivate?.();
  vi.resetAllMocks();
  mocks.windows.length = 0;
  mocks.webContents.length = 0;
  mocks.appListeners.clear();
  mocks.ipcListeners.clear();
  mocks.defaultSession = createSession("default");
  mocks.otherSession = createSession("open-orpheus");
  mocks.child.mockReturnValue(mocks.logger);
});

describe("built-in devtools plugin", () => {
  it("registers one scoped default-session preload, tracks pages, and reloads only the main window", async () => {
    const main = createWindow("orpheus://orpheus/pub/app.html");
    const other = createWindow("orpheus://orpheus/pub/subApp.html");

    await activatePlugin(main.window);

    expect(mocks.defaultSession!.registerPreloadScript).toHaveBeenCalledTimes(1);
    const registration = mocks.defaultSession!.registerPreloadScript.mock.calls[0][0] as {
      type: string;
      filePath: string;
      includeGlobs: string[];
    };
    expect(registration.type).toBe("frame");
    expect(registration.filePath).toMatch(/early[/\\]preload\.cjs$/);
    expect(registration.includeGlobs).toEqual(["orpheus://orpheus/*"]);
    expect(mocks.otherSession!.registerPreloadScript).not.toHaveBeenCalled();

    expect(main.window.webContents.reload).toHaveBeenCalledTimes(1);
    expect(other.window.webContents.reload).not.toHaveBeenCalled();
    expect(main.window.webContents.listeners.has("before-input-event")).toBe(true);
    expect(other.window.webContents.listeners.has("before-input-event")).toBe(true);
    expect(mocks.ipcListeners.has(DEVTOOLS_PORT_CHANNEL)).toBe(true);
    expect(mocks.appListeners.has("web-contents-created")).toBe(true);
  });

  it("succeeds without a main window and without any target pages", async () => {
    await activatePlugin(null);
    expect(mocks.defaultSession!.registerPreloadScript).toHaveBeenCalledTimes(1);
  });

  it("returns a stable, distinct port for each default-session target page", async () => {
    const first = createWindow("orpheus://orpheus/pub/app.html");
    const second = createWindow("orpheus://orpheus/some/other/page?x=1");

    await activatePlugin(first.window);

    const firstPort = portRequest(first.window.webContents);
    expect(typeof firstPort).toBe("number");
    expect(portRequest(first.window.webContents)).toBe(firstPort);

    const secondPort = portRequest(second.window.webContents);
    expect(typeof secondPort).toBe("number");
    expect(secondPort).not.toBe(firstPort);

    first.window.webContents.destroy();
    const replacement = createWindow("orpheus://orpheus/another");
    mocks.appListeners.get("web-contents-created")?.({}, replacement.window.webContents);
    const replacementPort = portRequest(replacement.window.webContents);
    expect(replacementPort).not.toBe(secondPort);
    expect(replacementPort).not.toBe(firstPort);
  });

  it("rejects port lookup from child frames, non-orpheus pages and non-default sessions", async () => {
    const target = createWindow("orpheus://orpheus/pub/app.html");
    const nonTarget = createWindow("https://music.163.com/");
    const otherSession = createWindow("orpheus://orpheus/pub/app.html", mocks.otherSession!);

    await activatePlugin(target.window);

    expect(portRequest(target.window.webContents, {})).toBeNull();
    expect(portRequest(nonTarget.window.webContents)).toBeNull();
    expect(portRequest(otherSession.window.webContents)).toBeNull();
  });

  it("opens and focuses the paired DevTools window from Alt+F12 and CmdOrCtrl+Alt+Shift+I", async () => {
    const first = createWindow("orpheus://orpheus/pub/app.html");
    const second = createWindow("orpheus://orpheus/other");
    await activatePlugin(first.window);

    const prevent = vi.fn();
    const event = { preventDefault: prevent };
    const onKeyFirst = first.window.webContents.listeners.get("before-input-event")!;
    const onKeySecond = second.window.webContents.listeners.get("before-input-event")!;

    onKeyFirst(event, keyDown("x"));
    expect(mocks.windows).toHaveLength(2);
    expect(prevent).not.toHaveBeenCalled();

    onKeyFirst(event, keyDown("F12"));
    expect(mocks.windows).toHaveLength(2);
    expect(prevent).not.toHaveBeenCalled();

    onKeyFirst(event, keyDown("F12", { alt: true }));
    expect(mocks.windows).toHaveLength(3);
    expect(prevent).toHaveBeenCalledTimes(1);

    onKeyFirst(event, keyDown("I", { shift: true, control: true }));
    expect(mocks.windows).toHaveLength(3);
    expect(prevent).toHaveBeenCalledTimes(1);

    onKeyFirst(event, keyDown("I", { shift: true, control: true, alt: true }));
    expect(mocks.windows).toHaveLength(3);
    expect(prevent).toHaveBeenCalledTimes(2);
    const firstDevtools = mocks.windows[2].window;
    expect(firstDevtools.focus).toHaveBeenCalledTimes(1);

    onKeyFirst(event, keyDown("i", { type: "keyUp", shift: true, control: true, alt: true }));
    expect(mocks.windows).toHaveLength(3);
    expect(prevent).toHaveBeenCalledTimes(2);

    onKeySecond(event, keyDown("F12", { alt: true }));
    expect(mocks.windows).toHaveLength(4);
    expect(prevent).toHaveBeenCalledTimes(3);
    expect(mocks.windows[3].window.focus).not.toHaveBeenCalled();
  });

  it("assigns each DevTools window its own port and pairs them independently", async () => {
    const first = createWindow("orpheus://orpheus/pub/app.html");
    const second = createWindow("orpheus://orpheus/other");
    await activatePlugin(first.window);

    first.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );
    second.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );

    expect(mocks.windows).toHaveLength(4);
    const firstDevtools = mocks.windows[2];
    const secondDevtools = mocks.windows[3];
    const firstPort = portRequest(first.window.webContents) as number;
    const secondPort = portRequest(second.window.webContents) as number;
    expect(firstDevtools.options.webPreferences?.additionalArguments).toEqual([
      `--devtools-port=${firstPort}`,
    ]);
    expect(secondDevtools.options.webPreferences?.additionalArguments).toEqual([
      `--devtools-port=${String(secondPort)}`,
    ]);
    expect(firstDevtools.options.webPreferences?.sandbox).toBe(false);
    expect(firstDevtools.window.loadFile.mock.calls[0][0]).toMatch(/frontend[/\\]index\.html$/);

    // Closing one inspected window closes only its DevTools window.
    first.window.webContents.destroy();
    expect(firstDevtools.window.close).toHaveBeenCalledTimes(1);
    expect(secondDevtools.window.close).not.toHaveBeenCalled();

    // Closing the DevTools window keeps the inspected entry and allows reopening
    // with the same port.
    (secondDevtools.window.close as unknown as () => void)();
    second.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );
    expect(mocks.windows).toHaveLength(5);
    const reopened = mocks.windows[4];
    expect(reopened.options.webPreferences?.additionalArguments).toEqual([
      `--devtools-port=${String(secondPort)}`,
    ]);
  });

  it("ignores non-orpheus pages and non-default sessions for shortcuts and tracking", async () => {
    const web = createWindow("https://music.163.com/");
    const otherSession = createWindow("orpheus://orpheus/pub/app.html", mocks.otherSession!);
    await activatePlugin(null);

    const prevent = vi.fn();
    web.window.webContents.emit(
      "before-input-event",
      { preventDefault: prevent },
      keyDown("F12", { alt: true })
    );
    otherSession.window.webContents.emit(
      "before-input-event",
      { preventDefault: prevent },
      keyDown("F12", { alt: true })
    );
    expect(mocks.windows).toHaveLength(2);
    expect(prevent).not.toHaveBeenCalled();

    // A newly created target window in the default session is tracked.
    createWindowInApp("orpheus://orpheus/new-page");
    const newWindow = mocks.windows[mocks.windows.length - 1];
    newWindow.window.webContents.emit(
      "before-input-event",
      { preventDefault: prevent },
      keyDown("F12", { alt: true })
    );
    expect(mocks.windows).toHaveLength(4);
    expect(prevent).toHaveBeenCalledTimes(1);

    // A new non-default-session window is ignored.
    const otherNew = createWindowInApp("orpheus://orpheus/new-page", mocks.otherSession!);
    otherNew.window.webContents.emit(
      "before-input-event",
      { preventDefault: prevent },
      keyDown("F12", { alt: true })
    );
    expect(mocks.windows).toHaveLength(5);
  });

  it("closes the paired DevTools window when its page navigates away", async () => {
    const page = createWindow("orpheus://orpheus/pub/app.html");
    await activatePlugin(page.window);
    page.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );
    expect(mocks.windows).toHaveLength(2);
    const devtools = mocks.windows[1].window;

    page.window.webContents.emit("did-navigate", {}, "https://example.com/");
    expect(devtools.close).toHaveBeenCalledTimes(1);
  });

  it("deactivates idempotently: closes all windows and unregisters the preload", async () => {
    const first = createWindow("orpheus://orpheus/pub/app.html");
    const second = createWindow("orpheus://orpheus/other");
    await activatePlugin(first.window);

    first.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );
    second.window.webContents.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      keyDown("F12", { alt: true })
    );
    const firstDevtools = mocks.windows[2].window;
    const secondDevtools = mocks.windows[3].window;

    await deactivate?.();

    expect(firstDevtools.close).toHaveBeenCalledTimes(1);
    expect(secondDevtools.close).toHaveBeenCalledTimes(1);
    expect(mocks.defaultSession!.unregisterPreloadScript).toHaveBeenCalledWith("preload-default");
    expect(mocks.ipcListeners.has(DEVTOOLS_PORT_CHANNEL)).toBe(false);
    expect(mocks.appListeners.has("web-contents-created")).toBe(false);
    expect(first.window.webContents.listeners.has("before-input-event")).toBe(false);
    expect(second.window.webContents.listeners.has("before-input-event")).toBe(false);

    await deactivate?.();
    expect(mocks.defaultSession!.unregisterPreloadScript).toHaveBeenCalledTimes(1);
  });
});
