import type { BrowserWindow } from "electron";

import { LifecycleState, state as lifecycleState } from "../../lifecycle";
import type { OnDemandWindowState, WindowData } from "../types";
import { ManagedWindow } from "./ManagedWindow";

export abstract class OnDemandWindow<T extends WindowData = WindowData> extends ManagedWindow<T> {
  /** State bound to the single BrowserWindow */
  protected windowState: OnDemandWindowState | null = null;

  protected isBeingDismissed(): boolean {
    return this.windowState !== null && !this.windowState.alive;
  }

  /**
   * A pending first show counts: the window exists, it is just not on screen
   * yet, and the show request is what a policy switch has to carry over.
   */
  wantsToBeVisible(): boolean {
    return this.windowState?.alive === true;
  }

  // A window that hides itself is dismissed; `show()` recreates it.
  protected onWindowHidden(): void {
    // Except while the app is shutting down, where windows are taken off
    // screen only so the app looks closed. Destroying one here would leave a
    // shutdown task unable to reach its renderer, so the window stays bound
    // until the `app.quit()` that ends the sequence closes it for real.
    if (lifecycleState === LifecycleState.Quitting) return;
    this.hide();
  }

  show() {
    const existing = this.liveWindow();
    if (existing) {
      // The last window is still alive
      LOGGER.debug({ windowId: this.id }, "Revealed existing on-demand window");
      existing.show();
      return;
    }
    this.windowState = {
      alive: true,
    };
    // This show creates the surface, whose role the native layer decides from
    // the policy `createWindow` registered through `createBrowserWindow`.
    const wnd = this.createWindow(this.windowState);
    if (this.window !== wnd) this.window = wnd;
    return new Promise<void>((resolve) => {
      const closedHandler = () => {
        resolve();
      };
      wnd.once("closed", closedHandler);
      wnd.once("ready-to-show", () => {
        wnd.off("closed", closedHandler);
        LOGGER.debug({ windowId: this.id }, "On-demand window ready to show");
        wnd.show();
        resolve();
      });
    });
  }

  hide() {
    if (this.windowState) this.windowState.alive = false;
    // The binding is released right after this, which may happen before the
    // window's own close handlers run; record the last bounds here so an
    // on-demand window comes back where it was.
    this.savePlacement();
    this.liveWindow()?.close();
    this.window = null;
    LOGGER.debug({ windowId: this.id }, "Dismissed on-demand window");
  }

  abstract createWindow(state: OnDemandWindowState): BrowserWindow;
}

/**
 * Move a window to the other lifecycle policy.
 *
 * The bound window is dismissed and recreated by `create`; everything the
 * wrapper recorded (`name`, size limits, always-on-top, native input regions)
 * moves to the replacement, and so do the position and size it currently has —
 * a window the user moved or resized comes back where it was. A window that was
 * on screen, or was waiting to appear, is shown again, so the switch is only
 * visible as a re-created window, not as a disappearing one.
 *
 * The layer-shell policy moves with the rest. A window class that registers its
 * own policy does it for the surface it creates, so the replacement is a layer
 * surface right away; policy registered on the discarded wrapper is carried
 * over to the replacement's id, and can only take effect on the surface the
 * replacement creates afterwards, because `create` has already built one by the
 * time the hand-off happens.
 */
