import { createRequire } from "node:module";
import os from "node:os";

import type * as CompositorBinding from "@open-orpheus/compositor";
import type { LayerShellOptions as NativeLayerShellOptions } from "@open-orpheus/compositor";
import type * as WindowBinding from "@open-orpheus/window";

import { Compositor } from "@shared/types/compositor";

/**
 * The process's native bindings, one package per platform family.
 *
 * Linux is served by `@open-orpheus/compositor`: the display-server proxy that
 * also owns the Linux implementations of `dragWindow`, `setWindowAsBackground`
 * and `getUniqueDisplayId`, because all three need the connection it sits on.
 * macOS and Windows are served by `@open-orpheus/window`.
 *
 * Only the addon for this platform is required, so the other package is never
 * even resolved. Every function below therefore has to state what it does when
 * its platform has no implementation, which is the whole reason the fallbacks
 * are here instead of being compiled into the addon as no-op branches.
 */
const requireAddon = createRequire(import.meta.url);

const isLinux = os.platform() === "linux";

const compositor = (isLinux ? requireAddon("@open-orpheus/compositor") : null) as
  | typeof CompositorBinding
  | null;

const windowBinding = (isLinux ? null : requireAddon("@open-orpheus/window")) as
  | typeof WindowBinding
  | null;

/**
 * Layer-shell state for a window the application is about to create.
 *
 * The addon declares `layer` as the string union its `string_enum` generates,
 * so there is nothing to mirror here: the names on the wire are the type.
 */
export type LayerShellOptions = NativeLayerShellOptions;

export type PopupCapability = CompositorBinding.PopupCapability;
export type WindowPointerPosition = CompositorBinding.WindowPointerPosition;
export type LatestWindowPress = CompositorBinding.LatestWindowPress;

/**
 * Which display protocol the session runs.
 *
 * The OS comes from `os.platform()`: only Linux has more than one display
 * protocol. On Linux the answer is the proxy's, not the environment's — it is
 * learned from an intercepted connection, so it stays `Unknown` until one has
 * been seen.
 */
export function getCompositor(): Compositor {
  if (os.platform() !== "linux") return Compositor.None;
  if (!compositor) return Compositor.Unknown;
  if (compositor.isWayland()) return Compositor.Wayland;
  if (compositor.isX11()) return Compositor.X11;
  return Compositor.Unknown;
}

/** Start a native window drag on the window behind `hwnd`. */
export function dragWindow(hwnd: Buffer): void {
  if (compositor) compositor.dragWindow(hwnd);
  else windowBinding?.dragWindow(hwnd);
}

/** Place the window behind `hwnd` in the desktop/background layer. */
export function setWindowAsBackground(hwnd: Buffer, displayId?: number | null): void {
  if (compositor) compositor.setWindowAsBackground(hwnd, displayId);
  else windowBinding?.setWindowAsBackground(hwnd, displayId);
}

/** A display id that stays the same across sessions. */
export function getUniqueDisplayId(displayId: number): string | null {
  if (compositor) return compositor.getUniqueDisplayId(displayId);
  return windowBinding?.getUniqueDisplayId(displayId) ?? null;
}

// --- display-server (Linux) ------------------------------------------------

/** Release completed native input callbacks on the JavaScript thread. */
export function drainWindowCallbacks(): void {
  compositor?.drainWindowCallbacks();
}

/** Attach the managed window id to the title so the proxy can read it. */
export function decorateWindowTitle(id: string, title: string): string {
  return compositor ? compositor.decorateWindowTitle(id, title) : title;
}

/** Listen for windows whose layer-shell role was refused. */
export function onLayerShellRoleRefused(callback: (windowId: string) => void): void {
  compositor?.onLayerShellRoleRefused(callback);
}

export function setInputRegion(
  windowHandle: string | Buffer,
  rects: { x: number; y: number; w: number; h: number }[] | null
): boolean {
  return compositor ? compositor.setInputRegion(windowHandle, rects) : false;
}

export function forgetWindowState(windowId: string): boolean {
  return compositor ? compositor.forgetWindowState(windowId) : false;
}

export function transferWindowState(fromId: string, toId: string): boolean {
  return compositor ? compositor.transferWindowState(fromId, toId) : false;
}

export function layerShellVersion(): number | null {
  return compositor ? compositor.layerShellVersion() : null;
}

export function setWindowLayerShell(
  windowId: string,
  options: LayerShellOptions | null | undefined
): boolean {
  if (!compositor) return options === null || options === undefined;
  return compositor.setWindowLayerShell(windowId, options ?? undefined);
}

export function setWindowLayerShellSize(windowId: string, width: number, height: number): boolean {
  return compositor ? compositor.setWindowLayerShellSize(windowId, width, height) : false;
}

export function validateLayerShellOptions(options: LayerShellOptions): boolean {
  return compositor ? compositor.validateLayerShellOptions(options) : false;
}

export function setWindowPopupPolicy(
  targetWindowId: string,
  parentWindowId: string,
  width: number,
  height: number,
  anchorX?: number | null,
  anchorY?: number | null,
  shadowInset?: number | null,
  anchorRectWidth?: number | null
): boolean {
  return compositor
    ? compositor.setWindowPopupPolicy(
        targetWindowId,
        parentWindowId,
        width,
        height,
        anchorX,
        anchorY,
        shadowInset,
        anchorRectWidth
      )
    : false;
}

export function clearWindowPopupPolicy(targetWindowId: string): boolean {
  return compositor ? compositor.clearWindowPopupPolicy(targetWindowId) : false;
}

export function getPopupCapability(): PopupCapability {
  return compositor ? compositor.getPopupCapability() : { supported: false, reason: "not-wayland" };
}

export function supportsNativeWaylandPopup(): boolean {
  return compositor ? compositor.supportsNativeWaylandPopup() : false;
}

export function captureCursorEnter(
  windowId: string,
  timeoutMs: number
): Promise<[number, number] | null> {
  return compositor ? compositor.captureCursorEnter(windowId, timeoutMs) : Promise.resolve(null);
}

export function captureWindowTouch(
  windowId: string,
  callback: (x: number, y: number) => void
): number {
  if (!compositor) throw new Error("Only supports Linux");
  return compositor.captureWindowTouch(windowId, callback);
}

export function cancelWindowTouch(token: number): boolean {
  return compositor ? compositor.cancelWindowTouch(token) : false;
}

export function captureWindowNextPointerAxis(
  windowId: string,
  callback: (axis: number) => void
): number {
  if (!compositor) throw new Error("Only supports Linux");
  return compositor.captureWindowNextPointerAxis(windowId, callback);
}

export function cancelWindowPointerAxisCapture(token: number): boolean {
  return compositor ? compositor.cancelWindowPointerAxisCapture(token) : false;
}

export function getPointerPosition(windowId: string): WindowPointerPosition | null {
  return compositor ? compositor.getPointerPosition(windowId) : null;
}

export function latestWindowPress(): LatestWindowPress | null {
  return compositor ? compositor.latestWindowPress() : null;
}

export function isWindowWaylandPopup(windowId: string): boolean {
  return compositor ? compositor.isWindowWaylandPopup(windowId) : false;
}

export function isWindowActivated(windowId: string): boolean {
  return compositor ? compositor.isWindowActivated(windowId) : false;
}

export function isWindowKeyboardFocused(windowId: string): boolean {
  return compositor ? compositor.isWindowKeyboardFocused(windowId) : false;
}

export function isWindowPointerInside(windowId: string): boolean {
  return compositor ? compositor.isWindowPointerInside(windowId) : false;
}

export function windowLastPressAgeMs(windowId: string): number | null {
  return compositor ? compositor.windowLastPressAgeMs(windowId) : null;
}

export function getWindowOutputDisplayId(windowId: string): number | null {
  return compositor ? compositor.getWindowOutputDisplayId(windowId) : null;
}

/** Current pointer position in root coordinates; X11 only. */
export function getCursorPosition(): [number, number] | null {
  if (!compositor) throw new Error("Only supports Linux");
  return compositor.getCursorPosition();
}

// --- window placement (Linux session management) ---------------------------

export type WindowSessionCapability = CompositorBinding.WindowSessionCapability;

/** Why the application asks the compositor for a session. */
export type WindowSessionReason = "Launch" | "Recover" | "SessionRestore";

/** Store the stable session id used by `xdg-session-management`. */
export function configureWindowSession(
  sessionId: string,
  reason: WindowSessionReason = "Launch"
): boolean {
  if (!compositor) return false;
  return compositor.configureWindowSession(
    sessionId,
    reason as unknown as CompositorBinding.WindowSessionReason
  );
}

/** Register (or clear) the stable session name of a managed window. */
export function setWindowSessionName(windowId: string, name: string | null): boolean {
  return compositor ? compositor.setWindowSessionName(windowId, name ?? undefined) : false;
}

/** Whether `xdg-session-management` is available for placement. */
export function getWindowSessionCapability(): WindowSessionCapability {
  return compositor
    ? compositor.getWindowSessionCapability()
    : { supported: false, reason: "not-wayland" };
}
