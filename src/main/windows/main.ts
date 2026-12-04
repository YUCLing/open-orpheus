import os from "node:os";
import path from "node:path";

import { BrowserWindow, screen } from "electron";
import type { BrowserWindowConstructorOptions } from "electron";

import { ManagedWindow, setMainWindow } from "../window";
import { sendIfAlive } from "../util/send";
import { window as miniPlayerWindow } from "./mini-player";
import { LifecycleState, setLifecycleState } from "../lifecycle";
import { toError } from "@shared/util";

function getWindowState(wnd: BrowserWindow): "minimize" | "maximize" | "restore" {
  return wnd.isMinimized() ? "minimize" : wnd.isMaximized() ? "maximize" : "restore";
}

function getWindowSizeStatus(
  wnd: BrowserWindow
): ["minimize" | "maximize" | "restore", number, number, number] {
  const bounds = wnd.getContentBounds();
  const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor;
  return [
    getWindowState(wnd),
    bounds.width * scaleFactor,
    bounds.height * scaleFactor,
    scaleFactor,
  ];
}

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

  const sendSizeStatus = mainWindow.sendSizeStatus.bind(mainWindow);

  const sendResizeDone = () => {
    const bounds = wnd.getContentBounds();
    const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor;
    sendIfAlive(wnd, "channel.call", "winhelper.onsizeWindowDone", {
      top: 0,
      left: 0,
      right: bounds.width * scaleFactor,
      bottom: bounds.height * scaleFactor,
      deviceScaleFactor: scaleFactor,
    });
  };

  if (isLinux) {
    // Linux does not emit "resized", so debounce "resize" to emulate resize-end.
    // LayoutStore checks onSizeStatus against the window size snapshot it took
    // before handling the event, so onsizeWindowDone must arrive before that
    // check and carry physical pixels (the renderer divides them by
    // devicePixelRatio to get DIP).
    const sendSizeDoneAndStatus = () => {
      const [status, width, height, scaleFactor] = getWindowSizeStatus(wnd);
      sendIfAlive(wnd, "channel.call", "winhelper.onsizeWindowDone", {
        top: 0,
        left: 0,
        right: width,
        bottom: height,
        deviceScaleFactor: scaleFactor,
      });
      sendIfAlive(
        wnd,
        "channel.call",
        "winhelper.onSizeStatus",
        status,
        width,
        height,
        scaleFactor
      );
    };

    // TODO(maybe): Some layout depends on windowWidth/windowHeight updating during
    // resize, but this only syncs them at resize-end.
    let resizeEndTimer: NodeJS.Timeout | undefined;

    wnd.on("resize", () => {
      if (resizeEndTimer) {
        clearTimeout(resizeEndTimer);
      }

      resizeEndTimer = setTimeout(sendSizeDoneAndStatus, 150);
    });

    wnd.on("maximize", sendSizeDoneAndStatus);
    wnd.on("minimize", sendSizeDoneAndStatus);
    wnd.on("restore", sendSizeDoneAndStatus);
  } else {
    wnd.on("maximize", sendSizeStatus);
    wnd.on("minimize", sendSizeStatus);
    wnd.on("restore", sendSizeStatus);
    // The order is intentional, the renderer will catch it since there's a debounce
    // for size status events
    wnd.on("resized", sendSizeStatus);
    wnd.on("resized", sendResizeDone);
  }

  wnd.on("focus", () => {
    sendIfAlive(wnd, "channel.call", "winhelper.onfocus");
  });
  wnd.on("blur", () => {
    sendIfAlive(wnd, "channel.call", "winhelper.onlosefocus");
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
    this.requestCloseApproval(() => this.send("channel.call", "winhelper.onclose"));
    this.createBrowserWindow(mainWindowOptions);
    setupMainWindow(this);
    LOGGER.info({ windowId: this.id }, "Main window created");
  }

  sendSizeStatus() {
    if (!this.window || this.window.isDestroyed()) return;
    sendIfAlive(
      this.window,
      "channel.call",
      "winhelper.onSizeStatus",
      ...getWindowSizeStatus(this.window)
    );
  }
}

export default async function createMainWindow() {
  return new MainWindow();
}
