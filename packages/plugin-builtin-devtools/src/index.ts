import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import type { LoadedModule, PluginModule, PluginRuntime } from "@open-orpheus/plugin-api";
import { BrowserWindow, app, ipcMain, session, shell, webContents } from "electron";
import type { Event, Input, IpcMainInvokeEvent, WebContents } from "electron";

import {
  DEVTOOLS_HOST,
  DEVTOOLS_PORT_CHANNEL,
  DEVTOOLS_PORT_ARG_PREFIX,
  isDevtoolsPort,
} from "./shared";

type Logger = LoadedModule<"@main/logger">["default"];

/** Resources live next to this module in `dist/`. */
const RESOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_PRELOAD_PATH = path.resolve(RESOURCE_ROOT, "..", "frontend", "preload.cjs");
const FRONTEND_HTML_PATH = path.resolve(RESOURCE_ROOT, "..", "frontend", "index.html");

/** Localhost port range handed out to tracked windows. */
const PORT_RANGE_START = 8100;
const PORT_RANGE_END = 8999;

interface TrackedWindow {
  webContents: WebContents;
  port: number | null;
  devtoolsWindow: BrowserWindow | null;
  detach: () => void;
}

let logger: Logger | null = null;
let isAppUrl: LoadedModule<"@shared/util/url">["isAppUrl"] | null = null;
/** Inspected windows, keyed by their WebContents id. */
const trackedWindows = new Map<number, TrackedWindow>();
/** WebContents of the React DevTools windows this plugin created. */
const devtoolsWebContentsIds = new Set<number>();
/** Ports currently leased to tracked windows. */
const leasedPorts = new Set<number>();
let nextPortCandidate = PORT_RANGE_START;
/** True synchronously while this plugin constructs a DevTools BrowserWindow. */
let creatingDevtoolsWindow = false;
let portHandlerRegistered = false;
let lifecycleVersion = 0;
let portAllocationChain: Promise<void> = Promise.resolve();

function isOpenShortcut(input: Input): boolean {
  if (input.type !== "keyDown") return false;
  const key = input.key.toLowerCase();
  if (key === "f12") return input.alt;
  // CmdOrCtrl+Alt+Shift+I, matching Chromium's DevTools accelerator.
  return key === "i" && input.shift && input.alt && (input.control || input.meta);
}

function isDefaultSessionWebContents(target: WebContents): boolean {
  return !target.isDestroyed() && target.session === session.defaultSession;
}

function isOrpheusPageWebContents(target: WebContents): boolean {
  if (!isDefaultSessionWebContents(target) || devtoolsWebContentsIds.has(target.id)) return false;
  try {
    return isAppUrl?.(target.getURL()) ?? false;
  } catch {
    // The WebContents may have been destroyed.
    return false;
  }
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    const finish = (available: boolean): void => {
      probe.removeAllListeners();
      if (!probe.listening) {
        resolve(available);
        return;
      }
      probe.close(() => resolve(available));
    };
    probe.once("error", () => finish(false));
    probe.once("listening", () => finish(true));
    probe.listen(port, DEVTOOLS_HOST);
  });
}

function enqueuePortAllocation<T>(task: () => Promise<T>): Promise<T> {
  const result = portAllocationChain.then(task, task);
  portAllocationChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function allocatePort(expectedLifecycle: number): Promise<number | null> {
  const span = PORT_RANGE_END - PORT_RANGE_START + 1;
  for (let i = 0; i < span; i++) {
    const port = nextPortCandidate;
    nextPortCandidate = port === PORT_RANGE_END ? PORT_RANGE_START : port + 1;
    if (leasedPorts.has(port)) continue;
    if (!(await isPortAvailable(port))) continue;
    if (lifecycleVersion !== expectedLifecycle) return null;
    if (leasedPorts.has(port)) continue;
    leasedPorts.add(port);
    return port;
  }
  logger?.error(
    { start: PORT_RANGE_START, end: PORT_RANGE_END },
    "No free React DevTools backend port available"
  );
  return null;
}

function releasePort(port: number | null): void {
  if (port !== null) leasedPorts.delete(port);
}

function ensurePort(entry: TrackedWindow, expectedLifecycle: number): Promise<number | null> {
  return enqueuePortAllocation(async () => {
    if (lifecycleVersion !== expectedLifecycle) return null;
    if (entry.port !== null) return entry.port;
    const port = await allocatePort(expectedLifecycle);
    if (port === null) return null;
    if (
      lifecycleVersion !== expectedLifecycle ||
      trackedWindows.get(entry.webContents.id) !== entry
    ) {
      releasePort(port);
      return null;
    }
    entry.port = port;
    return port;
  });
}

function closeDevtoolsWindow(entry: TrackedWindow): void {
  const wnd = entry.devtoolsWindow;
  entry.devtoolsWindow = null;
  if (wnd && !wnd.isDestroyed()) wnd.close();
}

function detachTrackedWindow(entry: TrackedWindow): void {
  entry.detach();
  trackedWindows.delete(entry.webContents.id);
  releasePort(entry.port);
  entry.port = null;
  closeDevtoolsWindow(entry);
}

function ensureTrackedWindow(target: WebContents): TrackedWindow | null {
  if (!isDefaultSessionWebContents(target) || devtoolsWebContentsIds.has(target.id)) return null;
  const existing = trackedWindows.get(target.id);
  if (existing) return existing;

  const onBeforeInput = (event: Event, input: Input): void => {
    if (!isOrpheusPageWebContents(target) || !isOpenShortcut(input)) return;
    event.preventDefault();
    void showDevToolsFor(target).catch((error) => {
      logger?.warn({ err: error }, "Failed to open React DevTools window");
    });
  };
  const onDestroyed = (): void => {
    const entry = trackedWindows.get(target.id);
    if (entry) detachTrackedWindow(entry);
  };
  const onNavigate = (_event: Event, url: string): void => {
    if (isAppUrl?.(url)) return;
    const entry = trackedWindows.get(target.id);
    if (entry) closeDevtoolsWindow(entry);
  };

  try {
    target.on("before-input-event", onBeforeInput);
    target.on("destroyed", onDestroyed);
    target.on("did-navigate", onNavigate);
  } catch (error) {
    logger?.warn({ err: error }, "Failed to attach listeners to a WebContents");
    return null;
  }

  const entry: TrackedWindow = {
    webContents: target,
    port: null,
    devtoolsWindow: null,
    detach: () => {
      const off = (event: string, listener: (...args: never[]) => void): void => {
        try {
          (target.off as (event: string, listener: (...args: never[]) => void) => void)(
            event,
            listener
          );
        } catch {
          // The WebContents may already be destroyed.
        }
      };
      off("before-input-event", onBeforeInput as unknown as (...args: never[]) => void);
      off("destroyed", onDestroyed);
      off("did-navigate", onNavigate as unknown as (...args: never[]) => void);
    },
  };
  trackedWindows.set(target.id, entry);
  return entry;
}

function openDevtoolsWindow(port: number): BrowserWindow {
  creatingDevtoolsWindow = true;
  let wnd: BrowserWindow;
  try {
    wnd = new BrowserWindow({
      width: 1000,
      height: 700,
      title: "React DevTools",
      show: false,
      webPreferences: {
        // The vendored standalone frontend needs Node.js built-ins (`ws`,
        // `http`, `fs`, ...), so the preload runs unsandboxed. The page itself
        // has no Node access; `contextIsolation` and `nodeIntegration: false`
        // stay on.
        preload: FRONTEND_PRELOAD_PATH,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: [`${DEVTOOLS_PORT_ARG_PREFIX}${port}`],
      },
    });
    wnd.setMenuBarVisibility(false);
  } finally {
    creatingDevtoolsWindow = false;
  }
  const webContentsId = wnd.webContents.id;
  // Cover hosts that emit `web-contents-created` asynchronously, after the
  // synchronous construction guard above has been cleared.
  devtoolsWebContentsIds.add(webContentsId);

  wnd.once("ready-to-show", () => {
    if (!wnd.isDestroyed()) wnd.show();
  });
  wnd.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  wnd.on("closed", () => {
    devtoolsWebContentsIds.delete(webContentsId);
    for (const entry of trackedWindows.values()) {
      if (entry.devtoolsWindow === wnd) entry.devtoolsWindow = null;
    }
  });

  void wnd.loadFile(FRONTEND_HTML_PATH).then(
    () => logger?.info("React DevTools window loaded"),
    (error) => logger?.error({ err: error }, "Failed to load React DevTools window")
  );
  return wnd;
}

function focusDevtoolsWindow(wnd: BrowserWindow): void {
  if (wnd.isMinimized()) wnd.restore();
  wnd.show();
  wnd.focus();
}

async function showDevToolsFor(target: WebContents): Promise<void> {
  if (!isOrpheusPageWebContents(target)) return;
  const entry = ensureTrackedWindow(target);
  if (!entry) return;
  const expectedLifecycle = lifecycleVersion;
  const existing = entry.devtoolsWindow;
  if (existing && !existing.isDestroyed()) {
    focusDevtoolsWindow(existing);
    return;
  }
  const port = await ensurePort(entry, expectedLifecycle);
  if (port === null) return;
  if (
    lifecycleVersion !== expectedLifecycle ||
    trackedWindows.get(target.id) !== entry ||
    !isOrpheusPageWebContents(target)
  ) {
    return;
  }
  const opened = entry.devtoolsWindow;
  if (opened && !opened.isDestroyed()) {
    focusDevtoolsWindow(opened);
    return;
  }
  entry.devtoolsWindow = openDevtoolsWindow(port);
}

async function onPortRequest(event: IpcMainInvokeEvent): Promise<number | null> {
  try {
    const frame = event.senderFrame;
    if (frame === null || frame !== event.sender.mainFrame) return null;
    if (!isAppUrl?.(frame.url)) return null;
    const target = webContents.fromId(event.sender.id);
    if (!target || !isDefaultSessionWebContents(target) || devtoolsWebContentsIds.has(target.id)) {
      return null;
    }
    const entry = ensureTrackedWindow(target);
    if (!entry) return null;
    const expectedLifecycle = lifecycleVersion;
    const port = await ensurePort(entry, expectedLifecycle);
    if (port === null) return null;
    if (
      lifecycleVersion !== expectedLifecycle ||
      trackedWindows.get(target.id) !== entry ||
      !isDefaultSessionWebContents(target)
    ) {
      return null;
    }
    return port;
  } catch (error) {
    logger?.warn({ err: error }, "Failed to resolve a DevTools backend port");
    return null;
  }
}

function onWebContentsCreated(_event: Event, target: WebContents): void {
  if (creatingDevtoolsWindow) {
    // This is the DevTools frontend WebContents this plugin just created.
    if (isDefaultSessionWebContents(target)) devtoolsWebContentsIds.add(target.id);
    return;
  }
  if (!isDefaultSessionWebContents(target)) return;
  ensureTrackedWindow(target);
}

function cleanupAll(): void {
  if (portHandlerRegistered) {
    portHandlerRegistered = false;
    ipcMain.removeHandler(DEVTOOLS_PORT_CHANNEL);
  }
  for (const entry of trackedWindows.values()) {
    detachTrackedWindow(entry);
  }
  trackedWindows.clear();
  devtoolsWebContentsIds.clear();
  leasedPorts.clear();
  nextPortCandidate = PORT_RANGE_START;
  creatingDevtoolsWindow = false;
  lifecycleVersion += 1;

  try {
    app.off("web-contents-created", onWebContentsCreated);
  } catch {
    // Already removed.
  }
}

export const activate: PluginModule["activate"] = async (runtime: PluginRuntime) => {
  const [loggerModule, urlModule] = await Promise.all([
    runtime.registry.load("@main/logger"),
    runtime.registry.load("@shared/util/url"),
  ]);
  logger = loggerModule.default.child({ plugin: "devtools" });
  isAppUrl = urlModule.isAppUrl;

  try {
    ipcMain.handle(DEVTOOLS_PORT_CHANNEL, async (event) => {
      const port = await onPortRequest(event);
      return isDevtoolsPort(port) ? port : null;
    });
    portHandlerRegistered = true;
    app.on("web-contents-created", onWebContentsCreated);

    for (const target of webContents.getAllWebContents()) {
      if (!isDefaultSessionWebContents(target)) continue;
      if (devtoolsWebContentsIds.has(target.id)) continue;
      ensureTrackedWindow(target);
    }
  } catch (error) {
    cleanupAll();
    logger = null;
    isAppUrl = null;
    throw error;
  }

  logger.info("React DevTools main realm activated");
};

export const deactivate: PluginModule["deactivate"] = () => {
  logger?.info("Deactivating React DevTools");
  cleanupAll();
  logger = null;
  isAppUrl = null;
};
