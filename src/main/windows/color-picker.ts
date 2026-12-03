import { join } from "node:path";

import { BrowserWindow } from "electron";

import { ManagedWindow } from "@main/window";
import { mountIpcHandlers } from "@main/bridge/window";
import { Color, ColorPickerContract } from "@shared/contracts/color-picker-api";

class ColorPickerWindow extends ManagedWindow {
  constructor(
    callback: (value: Color | null) => void,
    initial?: `#${string}`,
    parent?: BrowserWindow,
    oncolorchange?: (value: Color) => void
  ) {
    super();
    const wnd = this.createBrowserWindow({
      title: "选择颜色",
      width: 300 + 16 * 2,
      minWidth: 300 + 16 * 2,
      height: 500,
      resizable: false,
      // Hidden until the first `onColorChange`; no fallback.
      show: false,
      parent,
      webPreferences: {
        partition: "open-orpheus",
        preload: join(import.meta.dirname, "color-picker.cjs"),
      },
    });
    this.hideMenuBar();
    let finished = false;
    let revealed = false;
    mountIpcHandlers<ColorPickerContract>(wnd.webContents, "picker", {
      initialValue: async () => initial ?? "#ffffff",
      onColorChange: async (event, value) => {
        if (finished) return;
        if (!revealed) {
          // The window appears only after the renderer reports its initial
          // color. It cannot fail or time out; if it never happens, the GUI is
          // seriously broken.
          revealed = true;
          void this.show();
        }
        oncolorchange?.(value);
      },
      save: async (event, value) => {
        if (finished) return;
        callback(value);
        finished = true;
        wnd.close();
      },
    });
    wnd.on("closed", () => {
      if (finished) return;
      callback(null);
      finished = true;
    });
    this.loadGuiRoute("/color-picker");
  }
}

export default async function pickColor(
  initial?: `#${string}`,
  parent?: BrowserWindow,
  oncolorchange?: (value: Color) => void
) {
  return await new Promise<Color | null>((resolve) => {
    // The window reveals itself once the renderer reports its initial color.
    new ColorPickerWindow(resolve, initial, parent, oncolorchange);
  });
}
