import os from "node:os";
import path from "node:path";

import type { BrowserWindowConstructorOptions } from "electron";

import { ManagedWindow, setMainWindow } from "../window";
import { sendIfAlive } from "../util/send";
import { getWindowSizeStatus } from "../util/window";
import { window as miniPlayerWindow } from "./mini-player";
import { LifecycleState, setLifecycleState } from "../lifecycle";
import { toError } from "@shared/util/error";
import { CHANNEL_CALL } from "@shared/channel";

const mainWindowOptions = {
  width: 1280,
  height: 720,
  show: false,
  frame: false,
  webPreferences: {
    preload: path.join(import.meta.dirname, "preload.cjs"),
    additionalArguments: ["--preload-channel=main"],
  },
} satisfies BrowserWindowConstructorOptions;

/** Wire the main window's cross-window behaviour and lifecycle. */
function setupMainWindow(mainWindow: MainWindow) {
  const wnd = mainWindow.window;
  if (!wnd || wnd.isDestroyed()) return;
  const isLinux = os.platform() === "linux";

  // One report per event: the page stores the size from the resize-done payload
  // and validates the status against that stored size after a debounce, so both
  // messages must come from the same measurement.
  const sendSizeState = () => mainWindow.sendSizeStatus();

  if (isLinux) {
    // Linux does not emit "resized", so debounce "resize" to emulate resize-end.
    // TODO(maybe): Some layout depends on windowWidth/windowHeight updating during
    // resize, but this only syncs them at resize-end.
    let resizeEndTimer: NodeJS.Timeout | undefined;

    wnd.on("resize", () => {
      if (resizeEndTimer) {
        clearTimeout(resizeEndTimer);
      }

      resizeEndTimer = setTimeout(sendSizeState, 150);
    });
  } else {
    wnd.on("resized", sendSizeState);
  }

  // The page keeps its own maximized/minimized flags; `unmaximize` is the only
  // event that clears the first.
  wnd.on("maximize", sendSizeState);
  wnd.on("unmaximize", sendSizeState);
  wnd.on("minimize", sendSizeState);
  wnd.on("restore", sendSizeState);

  wnd.on("focus", () => {
    sendIfAlive(wnd, CHANNEL_CALL, "winhelper.onfocus");
  });
  wnd.on("blur", () => {
    sendIfAlive(wnd, CHANNEL_CALL, "winhelper.onlosefocus");
  });

  wnd.on("show", () => {
    LOGGER.debug("Main window shown");
    // Make sure mini player doesn't show together with main window
    void miniPlayerWindow.hide();
  });

  setLifecycleState(LifecycleState.MainWindowCreated, wnd);

  // Load App URL
  LOGGER.debug("Loading main window");
  void wnd.loadURL("orpheus://orpheus/pub/app.html").then(
    () => LOGGER.info("Main window loaded"),
    (error) => LOGGER.error({ err: toError(error) }, "Failed to load main window")
  );

  setMainWindow(wnd);
}

export class MainWindow extends ManagedWindow {
  constructor() {
    super();
    this.useWindowSession("main");
    // Closing the main window asks the app to shut down; quitting closes it.
    this.requestCloseApproval(() => this.send(CHANNEL_CALL, "winhelper.onclose"));
    this.createBrowserWindow(mainWindowOptions);
    setupMainWindow(this);
    LOGGER.info({ windowId: this.id }, "Main window created");
  }

  /**
   * Report the window's state and size to the page.
   *
   * Two messages from one measurement: `onsizeWindowDone` first, then
   * `onSizeStatus`. The page stores the size from the former immediately and
   * validates the latter against that stored size after a debounce, so the two
   * must not be measured separately; sizes are physical pixels because the page
   * multiplies its DIP viewport by the reported scale factor before comparing.
   */
  sendSizeStatus() {
    const wnd = this.window;
    if (!wnd || wnd.isDestroyed()) return;
    const [state, width, height, scaleFactor] = getWindowSizeStatus(wnd);
    sendIfAlive(wnd, CHANNEL_CALL, "winhelper.onsizeWindowDone", {
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      deviceScaleFactor: scaleFactor,
    });
    sendIfAlive(wnd, CHANNEL_CALL, "winhelper.onSizeStatus", state, width, height, scaleFactor);
  }
}

export default async function createMainWindow() {
  return new MainWindow();
}
