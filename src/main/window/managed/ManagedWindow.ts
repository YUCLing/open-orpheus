import { BrowserWindow, shell } from "electron";
import type { BaseWindow, BrowserWindowConstructorOptions } from "electron";
import Emittery from "emittery";
import { merge } from "es-toolkit";

import type { InputRegion } from "@shared/types/input-region";
import { toError } from "@shared/util/error";

import { LifecycleState, state as lifecycleState } from "../../lifecycle";
import type AppMenu from "../../menu";
import { isWayland } from "../../util/platform";
import { sendIfAlive } from "../../util/send";
import { guiUrl } from "../guiUrl";
import {
  applyInputRegion,
  decorateWindowTitle,
  forgetWindowState,
  registerLayerShellPolicy,
  rekeyWindowState,
  resizeLayerSurface,
} from "../native";
import type { LayerShellOptions } from "../native";
import { getWindowPlacement } from "../placement";
import {
  associateWindow,
  dissociateWindow,
  managedBrowserWindowFor,
  managedWindowById,
  managedWindowByName,
  nextWindowId,
  trackManagedWindow,
} from "../registry";
import type { WindowData, WindowEvents } from "../types";

export type AnyManagedWindow = ManagedWindow<any, any>;
export type BrowserManagedWindow = ManagedWindow<any, BrowserWindow>;

function shouldRespectSizeConstraints(wnd: BrowserWindow | BaseWindow) {
  return !wnd.isMaximized() && !wnd.isFullScreen();
}

/** `BrowserWindow.on`/`.off` as one callable, so one table can drive both. */
type WindowEventWire = (event: string, listener: (...args: never[]) => void) => void;

export abstract class ManagedWindow<
  Data extends WindowData = WindowData,
  TWindow extends BrowserWindow | BaseWindow = BrowserWindow,
> extends Emittery<WindowEvents<TWindow>> {
  /** The name the native layer knows this window by. */
  readonly id = nextWindowId();

  private _window: TWindow | null = null;
  private _data: Record<string, unknown> = Object.create(null);
  private _title = "";
  /** The cross-session placement key, when this window opted in. */
  private _sessionKey: string | null = null;

  private _lastOnClosedListener: (() => void) | null = null;
  /** Detaches every listener this wrapper attached to the bound window. */
  private _detachWindowListeners: (() => void) | null = null;
  private _closeNotifier: (() => void) | null = null;
  private _menuCloseUnsubscribe: (() => void) | null = null;

  /**
   * The window this wrapper owns.
   *
   * Assigning binds the window (wiring it up and emitting `bind`); assigning
   * `null` releases it. Every managed window is created by
   * [`createBrowserWindow`], so a wrapper holds at most one live window.
   */
  protected set window(value: TWindow | null) {
    if (this._window === value) return;
    const previous = this._window;
    if (previous) {
      this.setMenu(undefined);
      dissociateWindow(previous);
      this._detachWindowListeners?.();
      this._detachWindowListeners = null;
      if (this._lastOnClosedListener) previous.off("closed", this._lastOnClosedListener);
      void this.emit("unbind", previous);
    }
    this._window = value;
    if (value) {
      associateWindow(this, value);
      this._lastOnClosedListener = () => this.releaseWindow(value);
      value.on("closed", this._lastOnClosedListener);
      this._detachWindowListeners = this.attachWindowListeners(value);
      void this.emit("bind", value);
    }
  }

  get window(): TWindow | null {
    return this._window;
  }

  protected bindWindow(value: TWindow): void {
    this.window = value;
  }

  /** The window's title. The window itself is never asked for it. */
  get title(): string {
    return this._title;
  }

  /**
   * Set the window's title.
   *
   * This is the only way the title is ever written: the native layer keys the
   * window on the id that rides in front of it, so a title written straight to
   * the `BrowserWindow` would drop that id and with it the window's name.
   */
  setTitle(title: string): void {
    this._title = title;
    this.applyTitle();
  }

  /** What the native layer expects to see on the wire for this window. */
  private decoratedTitle(): string {
    // Only Wayland strips the id out again; elsewhere the decoration would show
    // up in the window title (invisible characters plus a visible number).
    return isWayland() ? decorateWindowTitle(this.id, this._title) : this._title;
  }

  private applyTitle(): void {
    this.liveWindow()?.setTitle(this.decoratedTitle());
  }

  /**
   * The page must not write the window title on Wayland.
   *
   * The managed id rides in the title, so a page title would either carry no id
   * or carry someone else's; it is taken, prevented, and written back by this
   * module instead. Attached only where the title is decorated.
   */
  private readonly _pageTitleListener = (event: Electron.Event, title: string) => {
    if (event.defaultPrevented) return; // Someone already handled this.
    event.preventDefault();
    if (title === this.decoratedTitle()) return;
    this.setTitle(title);
  };

  private readonly _maximizeListener = () => {
    this.setMenu(undefined);
    this.applySizeConstraints(this.liveWindow(), true);
  };
  private readonly _unmaximizeListener = () => {
    this.setMenu(undefined);
    this.applySizeConstraints(this.liveWindow());
  };
  private readonly _enterFullScreenListener = () => {
    this.setMenu(undefined);
    this.applySizeConstraints(this.liveWindow(), true);
  };
  private readonly _leaveFullScreenListener = () => {
    this.setMenu(undefined);
    this.applySizeConstraints(this.liveWindow());
  };
  // A popup's anchor belongs to the layout at opening time. Close the parent
  // window's menu rather than retaining that anchor after a layout resize.
  private readonly _resizeListener = () => {
    this.setMenu(undefined);
  };
  // Placement is recorded from the continuous move/resize events and once more
  // on close. The backend debounces the disk write.
  private readonly _placementListener = () => {
    this.savePlacement();
  };
  private readonly _showListener = () => {
    const wnd = this._window;
    if (!wnd) return;
    void this.emit("show", wnd);
  };
  private readonly _hideListener = () => {
    const wnd = this._window;
    if (!wnd) return;
    this.setMenu(undefined);
    this.onWindowHidden();
    void this.emit("hide", wnd);
  };
  private readonly _closeListener = (event: { preventDefault(): void }) => {
    if (
      this.isBeingDismissed() ||
      lifecycleState === LifecycleState.Quitting ||
      !this.preventsCloseRequest()
    ) {
      return;
    }
    event.preventDefault();
    this.onCloseRequested();
  };

  constructor() {
    super();
    trackManagedWindow(this);
  }

  /**
   * The listeners this wrapper owns, paired with their event.
   *
   * One table rather than an attach list and a separate off list: the two were
   * maintained by hand, and a listener added to only one of them leaked.
   */
  private windowListeners(
    wnd: TWindow
  ): ReadonlyArray<readonly [string, (...args: never[]) => void]> {
    const listeners: Array<readonly [string, (...args: never[]) => void]> = [
      ["resize", this._resizeListener],
      ["resize", this._placementListener],
      ["move", this._placementListener],
      ["close", this._placementListener],
      ["maximize", this._maximizeListener],
      ["unmaximize", this._unmaximizeListener],
      ["enter-full-screen", this._enterFullScreenListener],
      ["leave-full-screen", this._leaveFullScreenListener],
      ["show", this._showListener],
      ["hide", this._hideListener],
      ["close", this._closeListener],
    ];
    // Only Wayland puts the managed id in the title, so only there does the page
    // have to be kept from writing it. Elsewhere the title stays Electron's.
    if (isWayland() && wnd instanceof BrowserWindow) {
      listeners.push(["page-title-updated", this._pageTitleListener]);
    }
    return listeners;
  }

  /** Add or remove `listeners` on `wnd`; the event names are checked above. */
  private wireWindowListeners(
    wnd: TWindow,
    mode: "on" | "off",
    listeners: ReadonlyArray<readonly [string, (...args: never[]) => void]>
  ) {
    const wire = (wnd[mode] as unknown as WindowEventWire).bind(wnd);
    for (const [event, listener] of listeners) wire(event, listener);
  }

  /**
   * Attach the listeners this wrapper owns and return the matching detach.
   *
   * Called synchronously from the window setter: `Emittery` delivers its events
   * in a later microtask, which is too late for wiring that must exist before
   * the window is used. The detach closes over the table that was attached, so
   * a rebind cannot leave one behind even if the platform answer has changed.
   */
  private attachWindowListeners(wnd: TWindow): () => void {
    const listeners = this.windowListeners(wnd);
    this.wireWindowListeners(wnd, "on", listeners);

    if (wnd instanceof BrowserWindow) {
      wnd.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith("http://") || url.startsWith("https://")) {
          void shell.openExternal(url);
          LOGGER.debug({ windowId: this.id }, "Opened external link in the default browser");
        } else {
          const separator = url.indexOf(":");
          LOGGER.warn(
            {
              windowId: this.id,
              scheme: separator > 0 ? url.slice(0, separator) : "unknown",
            },
            "Blocked window open request with an unsupported scheme"
          );
        }
        return { action: "deny" };
      });
    }

    this.applyRecordedState(wnd);
    return () => this.wireWindowListeners(wnd, "off", listeners);
  }

  /**
   * Apply the size constraints this wrapper recorded to `wnd`, or clear them.
   *
   * `reset` is used while the window is maximized or full-screen: the compositor
   * owns the size then, and a constraint left behind would fight it.
   */
  private applySizeConstraints(wnd: TWindow | null, reset = false): void {
    if (!wnd) return;
    const maximum = this.getData("maximumSize");
    if (maximum) wnd.setMaximumSize(reset ? 0 : maximum.x, reset ? 0 : maximum.y);
    const minimum = this.getData("minimumSize");
    if (minimum) wnd.setMinimumSize(reset ? 0 : minimum.x, reset ? 0 : minimum.y);
  }

  /**
   * Apply the state this wrapper recorded to `wnd`.
   *
   * Called when a window is bound, and again when state moves to a window that
   * is already bound: a policy switch creates its replacement eagerly, so the
   * state arrives after that window exists.
   */
  private applyRecordedState(wnd: TWindow) {
    this.applySizeConstraints(wnd);
    const alwaysOnTop = this.getData("alwaysOnTop");
    if (alwaysOnTop !== undefined) {
      wnd.setAlwaysOnTop(alwaysOnTop);
    }
  }

  /**
   * The only place a `BrowserWindow` is constructed.
   *
   * Subclasses call this instead of `new BrowserWindow` so that ownership,
   * lifetime and native state all stay in one place. A window class that is a
   * layer surface registers its policy with [`setLayerShell`] before calling
   * this, so the policy is in place before the window — and therefore its first
   * role object — exists.
   */
  protected createBrowserWindow(options: BrowserWindowConstructorOptions): BrowserWindow {
    if (this._window) this.window = null;
    // Supply the decorated title from the first native role initialization,
    // not only after construction: the proxy needs the id to select its role.
    const { title, ...rest } = options;
    if (title !== undefined) this._title = title;
    // The placement backend may restore bounds and must see the window id and
    // session name before the surface (and its toplevel) exists.
    const placement = this._sessionKey ? getWindowPlacement() : null;
    const prepared =
      placement && this._sessionKey ? placement.prepare(this.id, this._sessionKey, rest) : rest;
    let wnd: BrowserWindow;
    try {
      wnd = new BrowserWindow(
        merge(merge({}, prepared), {
          title: this.decoratedTitle(),
          webPreferences: { disableWakeLocks: true },
        })
      );
    } catch (error) {
      // The policy may have been registered before the window existed; a window
      // that was never created must not leave one behind.
      registerLayerShellPolicy(this.id, null);
      if (placement && this._sessionKey) placement.release(this.id, this._sessionKey);
      LOGGER.error({ err: toError(error), windowId: this.id }, "Failed to create managed window");
      throw error;
    }
    this.window = wnd as TWindow;
    this.applyTitle();
    LOGGER.debug({ windowId: this.id }, "Managed window created");
    return wnd;
  }

  /**
   * Register the layer-shell policy this window should take, or clear it with
   * `null`.
   *
   * Call this before the window is created: the native layer keys the policy on
   * this window's id and consults it once, when the surface's role is decided,
   * and a role can be taken inside `new BrowserWindow` when the window is
   * created shown. `null` only takes effect once the window is recreated.
   *
   * Returns whether the policy could be sent at all; `false` means this window
   * will be an ordinary toplevel.
   */
  setLayerShell(options: LayerShellOptions | null): boolean {
    return registerLayerShellPolicy(this.id, options);
  }

  /**
   * Opt this window into cross-session placement under a stable `key`.
   *
   * Call before the window is created. On Wayland the key becomes the
   * `xdg-session-management` toplevel name; elsewhere it indexes the stored
   * normal bounds. Only singleton windows with a meaningful position should
   * opt in.
   */
  protected useWindowSession(key: string): void {
    if (!key) throw new Error("A window session key is required");
    this._sessionKey = key;
  }

  /** Record the window's current normal bounds with the placement backend. */
  savePlacement(): void {
    if (!this._sessionKey) return;
    const wnd = this.liveWindow();
    if (!(wnd instanceof BrowserWindow)) return;
    getWindowPlacement().save(this._sessionKey, wnd);
  }

  /**
   * Resize a layer surface that already exists.
   *
   * Only the size changes; anchors and margins stay as they were at role
   * creation. The request is applied at the surface's next commit, so the
   * caller must also make the window commit.
   */
  setLayerShellSize(width: number, height: number): boolean {
    return resizeLayerSurface(this.id, width, height);
  }

  /**
   * Release the native state this wrapper recorded (its layer-shell policy and
   * input region).
   *
   * Call it when the wrapper will not be used again. A window that merely hides
   * and is shown later keeps its id and must not call this: the native layer
   * needs the record for the surface it creates next. A discarded wrapper is
   * released automatically when it is collected; this is for callers that want
   * it to happen now.
   */
  releaseNativeState(): void {
    forgetWindowState(this.id);
    if (this._sessionKey) getWindowPlacement().release(this.id, this._sessionKey);
  }

  /** The bound window, or `null` once it is gone. Never a destroyed window. */
  protected liveWindow(): TWindow | null {
    const wnd = this._window;
    if (!wnd || wnd.isDestroyed()) return null;
    return wnd;
  }

  /**
   * Whether the window is on screen or has been asked to appear.
   *
   * A policy switch asks this rather than `isVisible()`: an on-demand window
   * that was shown but has not reached `ready-to-show` yet is not visible, and
   * treating that as "hidden" would drop the request along with the old window.
   */
  wantsToBeVisible(): boolean {
    return this.liveWindow()?.isVisible() ?? false;
  }

  /** Load a renderer route, using the dev server when one is configured. */
  protected loadGuiRoute(route = "/"): void {
    const wnd = this.liveWindow();
    if (!(wnd instanceof BrowserWindow)) return;
    LOGGER.debug({ windowId: this.id, route }, "Loading window route");
    void wnd.loadURL(guiUrl(route)).catch((error) => {
      LOGGER.error(
        { err: toError(error), windowId: this.id, route },
        "Failed to load window route"
      );
    });
  }

  protected hideMenuBar(): void {
    const wnd = this.liveWindow();
    if (wnd instanceof BrowserWindow) wnd.setMenuBarVisibility(false);
  }

  /**
   * Ask the application before closing instead of closing directly.
   *
   * Quitting the app and dismissing the window still bypass the request, so
   * `OnDemandWindow.hide()` and `app.quit()` keep working.
   */
  protected requestCloseApproval(notify: () => void): void {
    this._closeNotifier = notify;
  }

  /** Whether a close request should be held back for [`onCloseRequested`]. */
  protected preventsCloseRequest(): boolean {
    return this._closeNotifier !== null;
  }

  /** Called when the user asks to close a window that prevents it. */
  protected onCloseRequested(): void {
    this._closeNotifier?.();
  }

  /** Whether the application itself is taking the window down. */
  protected isBeingDismissed(): boolean {
    return false;
  }

  /** Called (synchronously) when the bound window reports that it was hidden. */
  protected onWindowHidden(): void {}

  private releaseWindow(wnd: TWindow) {
    if (this._window !== wnd) return;
    if (this._sessionKey) getWindowPlacement().release(this.id, this._sessionKey);
    // The setter releases the binding and the listeners.
    this.window = null;
    LOGGER.debug({ windowId: this.id }, "Managed window closed");
  }

  setData<K extends keyof Data>(key: K, data: Data[K]): void;
  setData<T = unknown>(key: string, data: T): void;
  setData(key: string, data: unknown): void {
    this._data[key] = data;
  }

  getData<K extends keyof Data>(key: K): Data[K] | undefined;
  getData<T = unknown>(key: string): T | undefined;
  getData(key: string): unknown | undefined {
    return this._data[key];
  }

  /** Replace the menu owned by this window and dispose the previous one. */
  setMenu(menu: AppMenu | undefined) {
    const previous = this.getData("menu");
    if (previous === menu) return;

    this._menuCloseUnsubscribe?.();
    this._menuCloseUnsubscribe = null;
    this.setData("menu", menu);
    previous?.close();

    if (menu) {
      this._menuCloseUnsubscribe = menu.on("close", () => {
        if (this.getData("menu") !== menu) return;
        this._menuCloseUnsubscribe?.();
        this._menuCloseUnsubscribe = null;
        this.setData("menu", undefined);
      });
    }
  }

  setMaximumSize(x: number, y: number) {
    x = Math.round(x);
    y = Math.round(y);
    const wnd = this.liveWindow();
    if (wnd && shouldRespectSizeConstraints(wnd)) {
      wnd.setMaximumSize(x, y);
    }
    this.setData("maximumSize", { x, y });
  }

  setMinimumSize(x: number, y: number) {
    x = Math.round(x);
    y = Math.round(y);
    const wnd = this.liveWindow();
    if (wnd && shouldRespectSizeConstraints(wnd)) {
      wnd.setMinimumSize(x, y);
    }
    this.setData("minimumSize", { x, y });
  }

  setAlwaysOnTop(flag: boolean) {
    this.liveWindow()?.setAlwaysOnTop(flag);
    this.setData("alwaysOnTop", flag);
  }

  /**
   * Set the regions this window receives input in.
   *
   * Only available on Linux; on Windows and macOS use Electron's
   * `BrowserWindow.setIgnoreMouseEvents`.
   *
   * On Wayland the native layer owns the region: it records it against the
   * window id and emits it immediately before the surface's next commit, since
   * a `set_input_region` is only adopted at a commit. The return value
   * therefore means "recorded", not "already in effect".
   */
  setWindowInputRegion(regions: InputRegion[]): boolean {
    return applyInputRegion(this.id, this.liveWindow(), regions);
  }

  send(channel: string, ...args: unknown[]) {
    const wnd = this.liveWindow();
    if (!(wnd instanceof BrowserWindow)) return false;
    return sendIfAlive(wnd, channel, ...args);
  }

  show(): void | Promise<void> {
    // The native layer applies the window's registered policy when its surface
    // takes a role, so this stays a plain forward.
    const wnd = this.liveWindow();
    if (!wnd) return;
    LOGGER.debug({ windowId: this.id }, "Managed window shown");
    wnd.show();
  }

  showNonDisturbing(): void | Promise<void> {
    const wnd = this.liveWindow();
    if (!wnd) return;
    const hasFocused = BrowserWindow.getAllWindows().find((v) => v.isFocused()) !== undefined;
    if (hasFocused) {
      LOGGER.debug({ windowId: this.id }, "Managed window shown");
      return wnd.show();
    } else {
      LOGGER.debug({ windowId: this.id }, "Managed window shown as inactive window");
      return wnd.showInactive();
    }
  }

  hide(): void | Promise<void> {
    const wnd = this.liveWindow();
    if (!wnd) return;
    LOGGER.debug({ windowId: this.id }, "Managed window hidden");
    wnd.hide();
  }

  /** Dismiss the bound window, bypassing the close policy. */
  destroy(): void {
    this.liveWindow()?.destroy();
  }

  /**
   * Hand everything this wrapper recorded to `target`.
   *
   * Move semantics: the source keeps nothing, so a discarded wrapper can no
   * longer be found by [`ManagedWindow.fromName`] or re-apply stale state.
   * Event subscribers are not carried over; consumers follow the module's live
   * `window` binding instead.
   */
  transferStateTo(
    target: ManagedWindow<any, BrowserWindow> | ManagedWindow<any, BaseWindow> | ManagedWindow
  ): void {
    const destination = target as unknown as ManagedWindow<any, any>;
    // A popup belongs to the old surface, not to the replacement wrapper.
    this.setMenu(undefined);
    destination.setMenu(undefined);
    if (this._sessionKey !== null) {
      destination._sessionKey = this._sessionKey;
    }
    this._sessionKey = null;
    const merged: Record<string, unknown> = Object.create(null);
    Object.assign(merged, destination._data, this._data);
    destination._data = merged;
    destination.setTitle(this._title);
    this._data = Object.create(null);
    // Native state is keyed by window id, so the native layer re-keys its own:
    // the discarded id keeps nothing and the replacement owns what it held.
    rekeyWindowState(this.id, destination.id);
    // A target that already has a window was bound before this state arrived,
    // so nothing else would apply the rest of it.
    const wnd = destination.liveWindow();
    if (wnd) destination.applyRecordedState(wnd);
  }

  static fromBrowserWindow(browserWindow: BrowserWindow): BrowserManagedWindow | undefined {
    return managedBrowserWindowFor(browserWindow);
  }
  static fromId(id: string): AnyManagedWindow | undefined {
    return managedWindowById(id);
  }
  static fromName(name: string): AnyManagedWindow | undefined {
    return managedWindowByName(name);
  }
}
