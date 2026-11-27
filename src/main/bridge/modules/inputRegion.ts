import os from "node:os";

import { InputRegionContract } from "@shared/contracts/input-region-api";
import { ManagedWindow } from "../../window";
import { mountIpcHandlers } from "../window";

export function registerInputRegionHandlers(wnd: Electron.BrowserWindow) {
  mountIpcHandlers<InputRegionContract>(wnd.webContents, "inputRegion", {
    setInputRegions: async (_ctx, regions) => {
      LOGGER.trace(
        { platform: os.platform(), regionCount: regions.length },
        "Input region update received"
      );
      if (!wnd || wnd.isDestroyed()) return false;
      if (os.platform() === "linux") {
        const managed = ManagedWindow.fromBrowserWindow(wnd);
        if (!managed) {
          LOGGER.warn(
            { platform: os.platform() },
            "Input region update skipped for unmanaged window"
          );
          return false;
        }
        return managed.setWindowInputRegion(regions);
      } else {
        // In Windows/macOS, we don't need to be so specific
        if (regions.length > 0) {
          wnd.setIgnoreMouseEvents(true, {
            forward: true,
          });
        } else {
          wnd.setIgnoreMouseEvents(false);
        }
        return true;
      }
    },
  });
}
