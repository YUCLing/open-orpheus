import type { BaseWindow, BrowserWindow } from "electron";

import {
  decorateWindowTitle,
  drainWindowCallbacks,
  forgetWindowState as nativeForgetWindowState,
  layerShellVersion as nativeLayerShellVersion,
  onLayerShellRoleRefused,
  setInputRegion as nativeSetInputRegion,
  setWindowLayerShell,
  setWindowLayerShellSize,
  transferWindowState as nativeTransferWindowState,
  validateLayerShellOptions,
} from "./bindings";
import type { LayerShellOptions } from "./bindings";

import type { InputRegion } from "@shared/types/input-region";

import { isWayland } from "../util/platform";

/**
 * The main process's view of the native window binding.
 *
 * Everything the application does to a window's native state goes through here,
 * so the rules that only apply on Wayland are stated once instead of at each
 * call site. The functions take a managed window id rather than a wrapper: the
 * native layer keys its state on that id, which is why it can be registered
 * before the window — and therefore its surface — exists.
 */
export { decorateWindowTitle, drainWindowCallbacks, onLayerShellRoleRefused };
export type { LayerShellOptions };

/** The layer-shell version advertised by a live compositor, or `null`. */
export function layerShellVersion(): number | null {
  return isWayland() ? nativeLayerShellVersion() : null;
}

/**
 * Register the layer-shell policy `windowId` should take, or clear it with
 * `null`.
 *
 * The native layer consults the policy once, when the surface's role is
 * decided, and a role can be taken while the window is still being constructed
 * when it is created shown. A compositor assigns a surface's role once and never
 * changes it, so a window that is already a layer surface stays one for as long
 * as its surface lives, and `null` only takes effect once the window is
 * recreated.
 *
 * The wrapper keeps no copy: the native layer owns the state, and
 * [`rekeyWindowState`] moves it when a policy switch replaces the window.
 *
 * Returns whether the policy could be sent at all; `false` means the compositor
 * cannot take layer surfaces or the options are unsendable, and the window will
 * be an ordinary toplevel.
 */
export function registerLayerShellPolicy(
  windowId: string,
  options: LayerShellOptions | null
): boolean {
  if (!isWayland()) return options === null;
  setWindowLayerShell(windowId, options);
  if (options === null) return true;
  return layerShellVersion() !== null && validateLayerShellOptions(options);
}

/**
 * Resize a layer surface that already exists.
 *
 * Only the size changes; anchors and margins stay as they were at role
 * creation. The request is applied at the surface's next commit (layer state is
 * double-buffered), so the caller must also make the window commit, which
 * `BaseWindowMenuSurface.applyMeasurement` does.
 */
export function resizeLayerSurface(windowId: string, width: number, height: number): boolean {
  if (!isWayland()) return false;
  return setWindowLayerShellSize(
    windowId,
    Math.max(1, Math.round(width)),
    Math.max(1, Math.round(height))
  );
}

/**
 * Move the native state recorded for one managed window to another.
 *
 * Native state is keyed by window id, so a policy switch that replaces the
 * wrapper has to re-key its own: the discarded id keeps nothing and the
 * replacement owns what it held.
 */
export function rekeyWindowState(fromId: string, toId: string): void {
  if (isWayland()) nativeTransferWindowState(fromId, toId);
}

/**
 * Release the native state recorded for a window that will not return.
 *
 * Do not call this for a window that merely hides and is shown again: it keeps
 * its id and needs the record for the surface it creates next.
 */
export function forgetWindowState(windowId: string): void {
  nativeForgetWindowState(windowId);
}

/** The x/y/w/h shape the native input-region API expects. */
function toNativeRegions(regions: InputRegion[]) {
  return regions.length ? regions.map((v) => ({ x: v.x, y: v.y, w: v.width, h: v.height })) : null;
}

/**
 * Set the regions `windowId` receives input in.
 *
 * On Wayland the native layer owns the region: it records it against the window
 * id and emits it immediately before the surface's next commit, since a
 * `set_input_region` is only adopted at a commit. Elsewhere the window handle is
 * addressed directly.
 *
 * The result means the region was recorded, not that it is already in effect.
 */
export function applyInputRegion(
  windowId: string,
  wnd: BrowserWindow | BaseWindow | null,
  regions: InputRegion[]
): boolean {
  const native = toNativeRegions(regions);
  if (isWayland()) return nativeSetInputRegion(windowId, native);
  if (!wnd) return false;
  return nativeSetInputRegion(wnd.getNativeWindowHandle(), native);
}
