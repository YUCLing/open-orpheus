import os from "node:os";

import { app, Menu, MenuItemConstructorOptions, nativeImage, NativeImage, Tray } from "electron";

import { mainWindow } from "./window";
import { sendIfAlive } from "./util/send";
import { assetFilePath } from "./util/path";
import { registerShutdownTask } from "./lifecycle";
import { SETTINGS } from "@shared/settings";
import { kv as settings } from "./settings";
import showManageWindow from "./windows/manage";

import iconFilename from "../../assets/icon_256.png?no-inline";
import { CHANNEL_CALL } from "@shared/channel";

let quitRequested = false;

const defaultIconPath = assetFilePath(iconFilename, import.meta.dirname);
const defaultMenuItems: MenuItemConstructorOptions[] = [
  {
    label: "管理 Open Orpheus",
    click: () => {
      showManageWindow();
    },
  },
  {
    label: "退出",
    click: () => {
      if (
        trayInstalled &&
        !quitRequested &&
        sendIfAlive(mainWindow, CHANNEL_CALL, "winhelper.onmenuclick", "exitApp", 0)
      ) {
        // NCM seems to be ready, and is not , we will go with graceful way as of now
        quitRequested = true;
        return;
      }
      app.quit();
    },
  },
];

export let trayInstalled = false;

let icon: NativeImage | null = null;
let tooltip: string | null = null;

const defaultIcon = createIconForDarwin(nativeImage.createFromPath(defaultIconPath));
if (defaultIcon.isEmpty()) {
  // An empty tray image is accepted silently by Electron and by the tray host,
  // so a wrong path only shows up as a missing icon in the panel.
  LOGGER.error({ defaultIconPath }, "Default tray icon could not be loaded");
}

const trayIcon = new Tray(defaultIcon);

trayIcon.setToolTip("Open Orpheus 启动中");
trayIcon.setContextMenu(Menu.buildFromTemplate(defaultMenuItems));

function createIconForDarwin(icon: NativeImage) {
  if (os.platform() !== "darwin") return icon;
  // On macOS, we need to generate a set of icons with different sizes
  const image = nativeImage.createEmpty();

  const sizes = [16, 32, 64];

  for (let i = 0; i < sizes.length; i++) {
    const size = sizes[i];
    image.addRepresentation({
      scaleFactor: i + 1,
      width: size,
      height: size,
      buffer: icon.resize({ width: size, height: size }).toPNG(),
    });
  }

  return image;
}

export function setIcon(newIcon: NativeImage) {
  newIcon = createIconForDarwin(newIcon);
  icon = newIcon;
  if (trayInstalled) {
    trayIcon.setImage(newIcon);
  }
  LOGGER.debug({ installed: trayInstalled, platform: os.platform() }, "Tray icon updated");
}

export function setTooltip(newTooltip: string) {
  tooltip = newTooltip;
  if (trayInstalled) {
    trayIcon.setToolTip(newTooltip);
  }
}

async function clickHandler() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Linux can only receives click, so a different behavior is used
  // The `onclick` will be send when main window is invisible, and `onrightclick` will be send when main window is visible
  const clickBehavior = await settings.get(SETTINGS.kTrayClickBehavior);
  sendIfAlive(
    mainWindow,
    CHANNEL_CALL,
    // We only send rightclick here if is Linux, the main window is visible, and the user has not set the click behavior to "always-show-main-window",
    // or, on Linux, if the user has set the click behavior to "always-show-menu", in which case we always send rightclick to show the menu
    os.platform() !== "linux" ||
      (clickBehavior !== "always-show-menu" && !mainWindow.isVisible()) ||
      clickBehavior === "always-show-main-window"
      ? "trayicon.onclick"
      : "trayicon.onrightclick"
  );
}

function rightClickHandler() {
  sendIfAlive(mainWindow, CHANNEL_CALL, "trayicon.onrightclick");
}

export function install() {
  if (trayInstalled) {
    LOGGER.warn("Tray icon is already installed");
    throw new Error("NCM already installed the tray icon");
  }
  if (!icon) {
    LOGGER.error("Cannot install tray icon because no icon is available");
    throw new Error("Tray icon not initialized");
  }
  trayIcon.setImage(icon);
  if (tooltip) {
    trayIcon.setToolTip(tooltip);
  } else {
    trayIcon.setToolTip("");
  }
  trayIcon.on("click", clickHandler);
  trayIcon.on("right-click", rightClickHandler);
  if (os.platform() === "linux") {
    trayIcon.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: "显示网易云音乐菜单",
          click: () => {
            // Although it can't be non-existing...
            sendIfAlive(mainWindow, CHANNEL_CALL, "trayicon.onrightclick");
          },
        },
        {
          type: "separator",
        },
        ...defaultMenuItems,
      ])
    );
  } else {
    trayIcon.setContextMenu(null);
  }
  trayInstalled = true;
}

export function uninstall() {
  if (!trayInstalled) {
    LOGGER.warn("Cannot uninstall tray icon because it is not installed");
    throw new Error("Tray icon not installed");
  }
  trayIcon.setToolTip("");
  trayIcon.off("click", clickHandler);
  trayIcon.off("right-click", rightClickHandler);
  trayIcon.setImage(defaultIcon);
  trayIcon.setContextMenu(Menu.buildFromTemplate(defaultMenuItems));
  trayInstalled = false;
}

/** Destroy the tray icon on shutdown. */
export function destroyTray() {
  LOGGER.debug("Destroying tray icon");
  trayIcon.destroy();
}

registerShutdownTask({ name: "tray", run: destroyTray });
