import { screen, type BaseWindow, type BrowserWindow } from "electron";

export function getWindowScaleFactor(wnd: BrowserWindow): number {
  const bounds = wnd.getBounds();
  return screen.getDisplayMatching(bounds).scaleFactor;
}

/** The window states the page's `LayoutStore` knows about. */
export type WindowState = "minimize" | "maximize" | "restore";

/**
 * What the page needs to know about a window: its state, the content size in
 * physical pixels, and the scale factor the page should see as
 * `window.devicePixelRatio`.
 */
export type WindowSizeStatus = [
  state: WindowState,
  width: number,
  height: number,
  scaleFactor: number,
];

export function getWindowState(wnd: BaseWindow): WindowState {
  return wnd.isMinimized() ? "minimize" : wnd.isMaximized() ? "maximize" : "restore";
}

/**
 * Measure a window the way the page validates it.
 *
 * `LayoutStore` multiplies its own viewport (`window.innerWidth`, in DIP) by
 * the reported scale factor and compares that against the size it is sent, so
 * the size here is physical pixels: content bounds times the display scale
 * factor. It also compares the factor itself against `devicePixelRatio`, which
 * is why it is reported separately instead of being folded into the size.
 */
export function getWindowSizeStatus(wnd: BaseWindow): WindowSizeStatus {
  const bounds = wnd.getContentBounds();
  const scaleFactor = screen.getDisplayMatching(bounds).scaleFactor;
  return [
    getWindowState(wnd),
    bounds.width * scaleFactor,
    bounds.height * scaleFactor,
    scaleFactor,
  ];
}
