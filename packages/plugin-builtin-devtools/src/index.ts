import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LoadedModule, PluginModule, PluginRuntime } from "@open-orpheus/plugin-api";
import { BrowserWindow, app, ipcMain, session, shell, webContents } from "electron";
import type { Event, IpcMainEvent, Input, WebContents } from "electron";

import {
  DEVTOOLS_PORT_ARG_PREFIX,
  DEVTOOLS_PORT_CHANNEL,
  isDevtoolsPort,
  isOrpheusPageUrl,
} from "./shared";

type Logger = LoadedModule<"@main/logger">["default"];
type MainWindow = NonNullable<LoadedModule<"@main/window/index">["mainWindow"]>;

/** Resources live next to this module in `dist/`. */
const RESOURCE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const EARLY_PRELOAD_PATH = path.resolve(RESOURCE_ROOT, "..", "early", "preload.cjs");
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
let mainWindow: MainWindow | null = null;
/** The registered default-session preload, kept so deactivation can unregister it. */
let preloadScriptId: string | null = null;
/** Inspected windows, keyed by their WebContents id. */
const trackedWindows = new Map<number, TrackedWindow>();
/** WebContents of the React DevTools windows this plugin created. */
const devtoolsWebContentsIds = new Set<number>();
/** Ports currently leased to tracked windows. */
const leasedPorts = new Set<number>();
let nextPortCandidate = PORT_RANGE_START;
/** True synchronously while this plugin constructs a DevTools BrowserWindow. */
let creatingDevtoolsWindow = false;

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
    return isOrpheusPageUrl(target.getURL());
  } catch {
    // The WebContents may have been destroyed.
    return false;
  }
}

function allocatePort(): number | null {
  const span = PORT_RANGE_END - PORT_RANGE_START + 1;
  for (let i = 0; i < span; i++) {
    const port = nextPortCandidate;
    nextPortCandidate = port === PORT_RANGE_END ? PORT_RANGE_START : port + 1;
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

function ensurePort(entry: TrackedWindow): number | null {
  if (entry.port !== null) return entry.port;
  const port = allocatePort();
  if (port === null) return null;
  entry.port = port;
  return port;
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
    showDevToolsFor(target);
  };
  const onDestroyed = (): void => {
    const entry = trackedWindows.get(target.id);
    if (entry) detachTrackedWindow(entry);
  };
  const onNavigate = (_event: Event, url: string): void => {
    if (isOrpheusPageUrl(url)) return;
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

function showDevToolsFor(target: WebContents): void {
  logger?.info("Got React DevTools request");
  if (!isOrpheusPageWebContents(target)) return;
  const entry = ensureTrackedWindow(target);
  if (!entry) return;
  const existing = entry.devtoolsWindow;
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const port = ensurePort(entry);
  if (port === null) return;
  entry.devtoolsWindow = openDevtoolsWindow(port);
}

function onPortRequest(event: IpcMainEvent): void {
  try {
    if (event.sender.session !== session.defaultSession) return;
    if (event.senderFrame !== event.sender.mainFrame) return;
    if (!isOrpheusPageWebContents(event.sender)) return;
    const entry = ensureTrackedWindow(event.sender);
    if (!entry) return;
    const port = ensurePort(entry);
    if (isDevtoolsPort(port)) event.returnValue = port;
  } catch {
    // The sender may have been destroyed while handling the request.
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
  for (const entry of trackedWindows.values()) {
    detachTrackedWindow(entry);
  }
  trackedWindows.clear();
  devtoolsWebContentsIds.clear();
  leasedPorts.clear();
  nextPortCandidate = PORT_RANGE_START;
  creatingDevtoolsWindow = false;

  if (preloadScriptId !== null) {
    try {
      session.defaultSession.unregisterPreloadScript(preloadScriptId);
    } catch (error) {
      logger?.warn({ err: error }, "Failed to unregister the React DevTools preload");
    }
    preloadScriptId = null;
  }

  try {
    ipcMain.off(DEVTOOLS_PORT_CHANNEL, onPortRequest);
  } catch {
    // Already removed.
  }
  try {
    app.off("web-contents-created", onWebContentsCreated);
  } catch {
    // Already removed.
  }
  mainWindow = null;
}

export const activate: PluginModule["activate"] = async (runtime: PluginRuntime) => {
  logger = (await runtime.registry.load("@main/logger")).default.child({ plugin: "devtools" });

  try {
    const windowModule = await runtime.registry.load("@main/window/index");
    mainWindow = windowModule.mainWindow ?? null;
  } catch (error) {
    logger.warn(
      { err: error },
      "Main window module unavailable; DevTools will track windows dynamically"
    );
    mainWindow = null;
  }

  preloadScriptId = session.defaultSession.registerPreloadScript({
    type: "frame",
    filePath: EARLY_PRELOAD_PATH,
    // Every top-level document served by `orpheus://orpheus`; the preload
    // additionally checks that it runs in the top-level frame.
    includeGlobs: ["orpheus://orpheus/*"],
  });

  try {
    ipcMain.on(DEVTOOLS_PORT_CHANNEL, onPortRequest);
    app.on("web-contents-created", onWebContentsCreated);

    for (const target of webContents.getAllWebContents()) {
      if (!isDefaultSessionWebContents(target)) continue;
      if (devtoolsWebContentsIds.has(target.id)) continue;
      ensureTrackedWindow(target);
    }

    // Only the main window is reloaded on activation. Other already-open
    // orpheus pages are not disturbed; they receive the hook on their next
    // reload or navigation.
    if (mainWindow && isOrpheusPageWebContents(mainWindow.webContents)) {
      mainWindow.webContents.reload();
    }
  } catch (error) {
    cleanupAll();
    logger = null;
    throw error;
  }

  logger.info("React DevTools preload registered for orpheus://orpheus pages");
};

export const deactivate: PluginModule["deactivate"] = () => {
  logger?.info("Deactivating React DevTools");
  cleanupAll();
  logger = null;
};
