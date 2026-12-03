import { DesktopEnvironment, layerShellVersion } from "@open-orpheus/window";

import { desktopEnvironment } from "../util/platform";

import { registerCallHandler } from "../calls";
import { registerShutdownTask } from "../lifecycle";
import MusicDesktopWindow from "../windows/music-desktop";
import { isAppUrl } from "../util/url";
import { displayFromUniqueId } from "@main/util/display";

export let musicDesktopWindow: MusicDesktopWindow | null = null;

// The window is destroyed with the app rather than left to Electron, which does
// not close it reliably on macOS.
registerShutdownTask({
  name: "music-desktop",
  run: () => {
    musicDesktopWindow?.destroy();
    musicDesktopWindow = null;
  },
});

// 乐评桌面支持
registerCallHandler<
  [],
  [
    {
      offscreen: boolean;
      support: boolean;
    },
  ]
>("desktop.support", () => [
  {
    offscreen: false,
    support:
      layerShellVersion() !== null ||
      [DesktopEnvironment.X11, DesktopEnvironment.Windows, DesktopEnvironment.Darwin].includes(
        desktopEnvironment()
      ),
  },
]);

registerCallHandler<
  [
    {
      url: string;
      visible: boolean;
      deviceId: string | "";
    },
  ],
  void
>("desktop.create", (event, params) => {
  // Checked before the current window is dropped, so a bad request changes
  // nothing.
  if (!isAppUrl(params.url)) {
    LOGGER.warn({ url: params.url }, "refused to create the music desktop window for url");
    return;
  }
  if (musicDesktopWindow) {
    musicDesktopWindow.destroy();
    musicDesktopWindow.releaseNativeState();
  }
  musicDesktopWindow = new MusicDesktopWindow(params.url);
  LOGGER.info(
    { visible: params.visible, deviceId: params.deviceId },
    "Music desktop window created"
  );
  const display = displayFromUniqueId(params.deviceId);
  if (display) {
    musicDesktopWindow.setDisplay(display);
  }
  if (params.visible) void musicDesktopWindow.show();
});

registerCallHandler<
  [
    {
      visible: boolean;
      deviceId: string | null;
    },
  ],
  void
>("desktop.show", (event, params) => {
  if (!musicDesktopWindow) return;
  LOGGER.debug(
    { visible: params.visible, deviceId: params.deviceId },
    "Music desktop window visibility changed"
  );
  const display = displayFromUniqueId(params.deviceId);
  if (display) {
    musicDesktopWindow.setDisplay(display);
  }
  if (params.visible) void musicDesktopWindow.show();
  else void musicDesktopWindow.hide();
});

registerCallHandler<[], void>("desktop.destroy", () => {
  if (!musicDesktopWindow) return;
  LOGGER.info("Music desktop window destroyed");
  musicDesktopWindow.destroy();
  musicDesktopWindow.releaseNativeState();
  musicDesktopWindow = null;
});
