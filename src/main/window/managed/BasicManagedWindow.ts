import type { BrowserWindowConstructorOptions } from "electron";

import { ManagedWindow } from "./ManagedWindow";

/**
 * A managed window with no lifecycle policy of its own.
 *
 * For short-lived windows (a `chrome://` info window, a renderer-requested
 * URL) that only need to be created through the wrapper.
 */
export class BasicManagedWindow extends ManagedWindow {
  constructor(options: BrowserWindowConstructorOptions) {
    super();
    this.createBrowserWindow(options);
  }
}
