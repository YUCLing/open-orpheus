import { join } from "node:path";

import { BrowserWindow } from "electron";

import { ManagedWindow } from "@main/window";
import { mountIpcHandlers } from "@main/bridge/window";
import { registerUserdataHandlers } from "@main/bridge/modules/stores";
import { Color, ColorPickerContract } from "@shared/contracts/color-picker-api";
import { USERDATA } from "@shared/userdata";
import { toError } from "@shared/util/error";
import { kv } from "@main/userdata";

const HISTORY_LIMIT = 30;

/** Pending writes, chained so concurrent picker windows cannot drop a color. */
let pending: Promise<unknown> = Promise.resolve();

/**
 * Records a confirmed color and returns the stored history.
 *
 * The read-merge-write runs inside the main process and is serialized: each
 * window confirms independently, so a stale renderer copy never overwrites a
 * color another window just added.
 */
export function rememberColor(color: `#${string}`): Promise<`#${string}`[]> {
  const run = pending.then(async () => {
    const history = (await kv.get(USERDATA.kColorPickerHistory)) ?? [];
    const next = [color, ...history.filter((entry) => entry !== color)].slice(0, HISTORY_LIMIT);
    await kv.set(USERDATA.kColorPickerHistory, next);
    return next;
  });
  pending = run.catch(() => undefined);
  return run;
}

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
      width: 300 + 16 + 200 + 16 * 2,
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
        // Confirming is final: deliver the result before the history write, so
        // closing the window while that write is in flight cannot turn the
        // already-confirmed color into a cancel.
        finished = true;
        callback(value);
        wnd.close();
        try {
          await rememberColor(value.hexString);
        } catch (error) {
          LOGGER.warn({ err: toError(error) }, "Failed to record the color history");
        }
      },
    });
    registerUserdataHandlers(wnd);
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
