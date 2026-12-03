import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";

import type { LayerShellOptions } from "../native";
import type { WindowData } from "../types";
import { ManagedWindow } from "./ManagedWindow";

/**
 * A short-lived `BrowserWindow` created as a layer surface.
 *
 * Cursor capture needs a mapped surface with a renderer; it is not a menu
 * surface, so it gets its own managed window. Keeping construction here is
 * what keeps every `BrowserWindow` creation inside the managed wrapper.
 */
export class LayerCaptureWindow extends ManagedWindow<WindowData, BrowserWindow> {
  constructor(
    options: BrowserWindowConstructorOptions,
    layerShell: LayerShellOptions,
    title: string
  ) {
    super();
    if (!this.setLayerShell(layerShell)) {
      throw new Error("layer-shell capture policy was refused");
    }
    try {
      this.createBrowserWindow(options);
    } catch (error) {
      this.setLayerShell(null);
      throw error;
    }
    this.setTitle(title);
  }
}
