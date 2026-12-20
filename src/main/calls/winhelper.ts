import { BrowserWindow, clipboard, nativeImage } from "electron";
import path from "node:path";
import os from "node:os";

import { dragWindow } from "../window/bindings";

import { SETTINGS } from "@shared/settings";
import type { AppMenuItem } from "@shared/types/menu";
import { MainWindow } from "@main/windows/main";

import { registerCallHandler } from "../calls";
import { loadFromOrpheusUrl } from "../orpheus";
import { pngFromIco } from "../util/image";
import { sendIfAlive } from "../util/send";
import { getWindowScaleFactor } from "../util/window";
import { BasicManagedWindow, mainWindow, ManagedWindow } from "../window";
import AppMenu from "../menu";
import { registerGlobalShortcut, unregisterGlobalShortcut } from "../shortcuts";
import * as settings from "../settings";
import { LifecycleState, setLifecycleState } from "../lifecycle";
import { isX11 } from "../util/platform";
import showManageWindow from "../windows/manage";
import MusicDesktopWindow from "../windows/music-desktop";
import { CHANNEL_CALL } from "@shared/channel";

function shouldApplyScaleFactor() {
  return os.platform() !== "linux" || isX11();
}

type MenuContainer = {
  content: string;
  hotkey: string;
  left_border_size: number;
  menu_type: "normal";
};
type MenuRequest = [MenuContainer, number];

// TODO: Implement this properly
registerCallHandler<[], [boolean]>("winhelper.isWindowFullScreen", () => [false]);

registerCallHandler<["minimize" | "maximize" | "restore" | "hide" | "show"], [boolean]>(
  "winhelper.showWindow",
  (event, show) => {
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (!wnd) return [false];

    switch (show) {
      case "minimize":
        wnd.minimize();
        break;
      case "maximize":
        wnd.maximize();
        break;
      case "restore":
        wnd.restore();
        break;
      case "hide":
        wnd.hide();
        break;
      case "show":
        wnd.show();
        break;
    }

    // The page's minimize guard is reset only by `onSizeStatus`, and a
    // `restore()` on an already-normal window emits no event, so report the
    // state explicitly instead of relying on the event.
    const managed = ManagedWindow.fromBrowserWindow(wnd);
    if (managed instanceof MainWindow) managed.sendSizeStatus();

    return [true];
  }
);

registerCallHandler<[string], void>("winhelper.setWindowTitle", (event, title) => {
  // Through the wrapper: the native layer keys the window on the id that
  // rides in its title, so a title written straight to the window would drop
  // the name the window is known by.
  const wnd = BrowserWindow.fromWebContents(event.sender);
  const managed = wnd ? ManagedWindow.fromBrowserWindow(wnd) : null;
  managed?.setTitle(title);
});

registerCallHandler<[string], void>(
  "winhelper.setWindowIconFromLocalFile",
  async (event, iconPath) => {
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (!wnd) return;

    const icon = await loadFromOrpheusUrl(iconPath);
    const buf = pngFromIco(icon.content as unknown as Uint8Array);
    const image = nativeImage.createFromBuffer(Buffer.from(buf));
    wnd.setIcon(image);
  }
);

registerCallHandler<[], void>("winhelper.initMainWindow", () => {
  return;
});
registerCallHandler<[], void>("winhelper.finishLoadMainWindow", (event) => {
  // Window cannot be not existing at this time
  LOGGER.info("Main window finished loading");
  setLifecycleState(LifecycleState.MainWindowLoaded, BrowserWindow.fromWebContents(event.sender)!);
});

type WindowPosition = {
  width: number;
  height: number;
  x: number;
  y: number;
  topmost: boolean;
};
registerCallHandler<[WindowPosition], void>(
  "winhelper.setWindowPosition",
  (event, { width, height, x, y, topmost }) => {
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (!wnd) return;
    const managedWindow = ManagedWindow.fromBrowserWindow(wnd);
    // Ignore requests from music desktop window
    if (managedWindow instanceof MusicDesktopWindow) return;
    const scaleFactor = shouldApplyScaleFactor() ? getWindowScaleFactor(wnd) : 1;
    width = Math.round(width / scaleFactor);
    height = Math.round(height / scaleFactor);
    x = Math.round(x / scaleFactor);
    y = Math.round(y / scaleFactor);
    wnd.setBounds({ width, height, x, y });
    wnd.setAlwaysOnTop(topmost);
  }
);

registerCallHandler<[], [WindowPosition]>("winhelper.getWindowPosition", (event) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return [{ width: 0, height: 0, x: 0, y: 0, topmost: false }];

  const bounds = wnd.getBounds();
  const topmost = wnd.isAlwaysOnTop();
  return [
    {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      topmost,
    },
  ];
});

type SizeLimit = { x: number; y: number };
let mainWindowSizeLimits: [SizeLimit, SizeLimit] | null = null;
registerCallHandler<[{ x: number; y: number }, { x: number; y: number }], void>(
  "winhelper.setWindowSizeLimit",
  async (event, min, max) => {
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (!wnd) return;
    const scaleFactor = shouldApplyScaleFactor() ? getWindowScaleFactor(wnd) : 1;
    if (
      wnd !== mainWindow ||
      (await settings.kv.get(SETTINGS.kWindowOverrideMainWindowSizeLimit)) !== "true"
    ) {
      // Use window module to set maximum size to avoid issues with maximized/fullscreen windows
      const managed = ManagedWindow.fromBrowserWindow(wnd);
      if (managed) {
        managed.setMinimumSize(min.x, min.y);
        managed.setMaximumSize(max.x * scaleFactor, max.y * scaleFactor);
      }
    }
    if (wnd == mainWindow) {
      mainWindowSizeLimits = [min, { x: max.x * scaleFactor, y: max.y * scaleFactor }];
    }
  }
);
settings.events.on("change", (e) => {
  if (!mainWindow) return;
  const { key, value } = e.data;
  if (key === SETTINGS.kWindowOverrideMainWindowSizeLimit) {
    const managed = ManagedWindow.fromBrowserWindow(mainWindow);
    if (!managed) return;
    if (value === "true" || !mainWindowSizeLimits) {
      managed.setMinimumSize(0, 0);
      managed.setMaximumSize(0, 0);
    } else {
      managed.setMinimumSize(mainWindowSizeLimits[0].x, mainWindowSizeLimits[0].y);
      managed.setMaximumSize(mainWindowSizeLimits[1].x, mainWindowSizeLimits[1].y);
    }
  }
});

registerCallHandler<[], void>("winhelper.bringWindowToTop", (event) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  wnd.show();
  wnd.focus();
});

registerCallHandler<
  [
    string,
    boolean,
    {
      x: number;
      y: number;
      width: number;
      height: number;
    },
  ],
  void
>("winhelper.setNativeWindowShow", async (event, id, show /*, workArea*/) => {
  if (!id) return;
  const wnd = ManagedWindow.fromName(id);
  if (!wnd) return;
  if (show) {
    await wnd.show();
    wnd.window?.focus();
  } else {
    void wnd.hide();
  }
  return;
});

type WindowDimensions = {
  factor: number;
  width: number;
  height: number;
  x: number;
  y: number;
};
type WindowAttributes = {
  bk_color: string;
  corner_size: number;
  resizable: boolean;
  spec_window: boolean;
  taskbarButton: boolean;
  visible: boolean;
};
registerCallHandler<[string, WindowDimensions, WindowAttributes], [boolean]>(
  "winhelper.launchWindow",
  (event, url, dimensions, attributes) => {
    const wnd = new BasicManagedWindow({
      width: dimensions.width,
      height: dimensions.height,
      resizable: attributes.resizable,
      show: attributes.visible,
      skipTaskbar: !attributes.taskbarButton,
      backgroundColor: attributes.bk_color,
      frame: !attributes.spec_window, // is this correct?
      webPreferences: {
        preload: path.join(import.meta.dirname, "preload.cjs"),
      },
    }).window;
    if (wnd) void wnd.loadURL(url);
    return [true];
  }
);

registerCallHandler<[], void>("winhelper.dragWindow", (event) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  const hwnd = wnd.getNativeWindowHandle();
  dragWindow(hwnd);
});

registerCallHandler<[], void>("winhelper.destroyWindow", (event) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  wnd.close();
});

registerCallHandler<[string, string[], boolean, { id: string }], void>(
  "winhelper.registerHotkey",
  (event, name, keys, isGlobal, extra) => {
    // 1409: being used
    // 0: success
    if (!isGlobal) {
      sendIfAlive(
        event.sender,
        CHANNEL_CALL,
        "winhelper.onRegisterHotkeyResult",
        name,
        isGlobal,
        0,
        extra
      );
      return;
    }
    const success = registerGlobalShortcut(name, keys, () => {
      sendIfAlive(event.sender, CHANNEL_CALL, "winhelper.onHotkey", name, isGlobal);
    });
    if (success) {
      LOGGER.debug({ name }, "Global hotkey registered");
    } else {
      LOGGER.warn({ name }, "Failed to register global hotkey, already in use");
    }
    sendIfAlive(
      event.sender,
      CHANNEL_CALL,
      "winhelper.onRegisterHotkeyResult",
      name,
      isGlobal,
      success ? 0 : 1409,
      extra
    );
  }
);

registerCallHandler<[string, string[], boolean, { id: string }], void>(
  "winhelper.unregisterHotkey",
  (event, name, isGlobal, extra) => {
    if (!isGlobal) {
      sendIfAlive(
        event.sender,
        CHANNEL_CALL,
        "winhelper.onUnregisterHotkeyResult",
        name,
        isGlobal,
        0,
        extra
      );
      return;
    }
    unregisterGlobalShortcut(name);
    LOGGER.debug({ name }, "Global hotkey unregistered");
    sendIfAlive(
      event.sender,
      CHANNEL_CALL,
      "winhelper.onUnregisterHotkeyResult",
      name,
      isGlobal,
      0,
      extra
    );
  }
);

registerCallHandler<[boolean], void>("winhelper.setWindowFullScreen", (event, fullscreen) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  wnd.setFullScreen(fullscreen);
});

registerCallHandler<MenuRequest, void>("winhelper.updateMenu", async (event, data /*id*/) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  const managed = ManagedWindow.fromBrowserWindow(wnd);
  if (!managed) return;
  const menu = managed.getData("menu");
  if (!menu) {
    return;
  }
  const menuItems = JSON.parse(data.content) as AppMenuItem[];
  menu.update(menuItems);
});

function parseMenuData(menuData: MenuRequest[0]) {
  return {
    ...menuData,
    content: JSON.parse(menuData.content) as AppMenuItem[],
    hotkey: JSON.parse(menuData.hotkey),
  };
}
registerCallHandler<MenuRequest, void>("winhelper.popupMenu", async (event, data, id) => {
  const wnd = BrowserWindow.fromWebContents(event.sender);
  if (!wnd) return;
  const managed = ManagedWindow.fromBrowserWindow(wnd);
  if (!managed) return;
  const parsedMenuData = parseMenuData(data);
  const platform = os.platform();
  const injectShowMainWindowMenuItem =
    platform === "linux" &&
    (await settings.kv.get(SETTINGS.kTrayClickBehavior)) === "always-show-menu";
  for (let i = 0; i < parsedMenuData.content.length; i++) {
    const item = parsedMenuData.content[i];
    // Inject "Manage Open Orpheus" menu item after "Settings" menu item
    if (
      platform !== "linux" &&
      item.image_path &&
      item.image_path.indexOf("menu/setting.svg") !== -1
    ) {
      parsedMenuData.content.splice(i + 1, 0, {
        menu: true,
        separator: false,
        enable: true,
        children: null,
        image_color: "#00000000",
        menu_id: "openOrpheus.manage",
        text: "管理 Open Orpheus",
      });
      i++; // Skip the injected menu item
    }
    // Inject show main window menu item if tray.clickBehavior is "always-show-menu"
    if (injectShowMainWindowMenuItem && item.menu_id === "exitApp") {
      parsedMenuData.content.splice(i, 0, {
        menu: true,
        separator: false,
        enable: true,
        children: null,
        image_color: "#00000000",
        menu_id: "openOrpheus.showMainWindow",
        text: "显示主窗口",
      });
      i++; // Skip the injected menu item
    }
  }
  const onClick = (itemId: string | null) => {
    if (itemId === "openOrpheus.manage") {
      showManageWindow();
      return;
    } else if (itemId === "openOrpheus.showMainWindow") {
      sendIfAlive(event.sender, CHANNEL_CALL, "trayicon.onclick");
      return;
    }
    sendIfAlive(event.sender, CHANNEL_CALL, "winhelper.onmenuclick", itemId, id);
  };
  const menu = new AppMenu(parsedMenuData.content);
  managed.setMenu(menu);
  menu.setClickHandler(onClick);
  await menu.show(wnd);
});

registerCallHandler<[string], void>("winhelper.setClipBoardData", (event, data) => {
  void clipboard.writeText(data);
});
