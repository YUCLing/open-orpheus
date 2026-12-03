import { BrowserWindow } from "electron";
import type { BaseWindow } from "electron";

import type { AnyManagedWindow, BrowserManagedWindow } from "./managed/ManagedWindow";
import { forgetWindowState } from "./native";

/** One wrapper per window: a window is never wrapped twice. */
const browserManagedWindowMap = new WeakMap<BrowserWindow, BrowserManagedWindow>();
const baseWindowManagedMap = new WeakMap<BaseWindow, AnyManagedWindow>();

/**
 * Names managed windows for the native layer.
 *
 * Generated here rather than taken from Electron, because it has to be known
 * before the window — and therefore before its surface — exists.
 */
let nextManagedWindowId = 1;

/** Every live wrapper, weakly: lookups by id or name, and the quitting hook. */
export const managedWindows = new Set<WeakRef<AnyManagedWindow>>();

const finalizationRegistry = new FinalizationRegistry<{
  ref: WeakRef<AnyManagedWindow>;
  id: string;
}>((held) => {
  managedWindows.delete(held.ref);
  // A discarded wrapper must not leave recorded native state behind. Ids are
  // never reused, so this can only affect a window that is already gone.
  try {
    forgetWindowState(held.id);
  } catch {
    // The native module can already be gone while the process tears down.
  }
});

/** The id the native layer will know the next managed window by. */
export function nextWindowId(): string {
  return String(nextManagedWindowId++);
}

/** Record `managed` for lookup, and for cleanup of its native state when collected. */
export function trackManagedWindow(managed: AnyManagedWindow): void {
  const ref = new WeakRef(managed);
  managedWindows.add(ref);
  finalizationRegistry.register(managed, { ref, id: managed.id });
}

/** Record that `managed` owns `wnd`. */
export function associateWindow(managed: AnyManagedWindow, wnd: BrowserWindow | BaseWindow): void {
  if (wnd instanceof BrowserWindow)
    browserManagedWindowMap.set(wnd, managed as BrowserManagedWindow);
  else baseWindowManagedMap.set(wnd, managed);
}

/** Forget a binding that is being released. */
export function dissociateWindow(wnd: BrowserWindow | BaseWindow): void {
  if (wnd instanceof BrowserWindow) browserManagedWindowMap.delete(wnd);
  else baseWindowManagedMap.delete(wnd);
}

/** Whether `wnd` is already wrapped, so it is not wrapped a second time. */
export function isWindowManaged(wnd: BrowserWindow | BaseWindow): boolean {
  return wnd instanceof BrowserWindow
    ? browserManagedWindowMap.has(wnd)
    : baseWindowManagedMap.has(wnd);
}

/** The wrapper that owns `wnd`, when one does. */
export function managedBrowserWindowFor(wnd: BrowserWindow): BrowserManagedWindow | undefined {
  return browserManagedWindowMap.get(wnd);
}

/** The wrapper the native layer knows as `id`. */
export function managedWindowById(id: string): AnyManagedWindow | undefined {
  for (const ref of managedWindows) {
    const managed = ref.deref();
    if (managed?.id === id) return managed;
  }
}

/** The wrapper that recorded `name` as its data. */
export function managedWindowByName(name: string): AnyManagedWindow | undefined {
  for (const ref of managedWindows) {
    const managed = ref.deref();
    if (managed?.getData("name") === name) return managed;
  }
}
