import type { BaseWindow } from "electron";

import { ManagedWindow } from "./ManagedWindow";
import type { WindowData } from "../types";

/** Managed `BaseWindow` host; the creator owns the `WebContentsView`. */
export class BaseWindowManagedWindow extends ManagedWindow<WindowData, BaseWindow> {
  attach(window: BaseWindow): void {
    this.bindWindow(window);
  }
}
