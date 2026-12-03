import type { BaseWindow, BrowserWindow } from "electron";

import type AppMenu from "../menu";

export type { InputRegion } from "@shared/types/input-region";

export interface WindowEvents<TWindow extends BrowserWindow | BaseWindow = BrowserWindow> {
  /** Window is created or is being bound with current ManagedWindow */
  bind: TWindow;
  /** Window is closed or is being unbound with current ManagedWindow */
  unbind: TWindow;
  show: TWindow;
  hide: TWindow;
  /**
   * The compositor refused the layer-shell role for this window.
   *
   * A surface's role is never released, so this happens when the window's
   * surface took an ordinary toplevel role before its policy was seen. It
   * cannot be fixed on that surface: whatever handles this has to re-create the
   * window, which is the only way to get a surface that can still take the
   * role.
   */
  layerShellRefused: TWindow;
}

export type WindowData = {
  name: string;
  maximumSize: { x: number; y: number };
  minimumSize: { x: number; y: number };
  alwaysOnTop: boolean;
  menu: AppMenu | undefined;
};

export interface OnDemandWindowState {
  alive: boolean;
}
