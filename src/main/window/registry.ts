import type { BaseWindow, BrowserWindow } from "electron";

import type { AnyManagedWindow, BrowserManagedWindow } from "./managed/ManagedWindow";
import { forgetWindowState } from "./native";

/**
 * The window each wrapper owns, and the wrapper that owns each window.
 *
 * Deliberately strong, in both directions: Electron collects a window once no
 * JavaScript reference to it remains, and the window then disappears — so a
 * bound wrapper has to root its window until the window closes, and the window
 * has to root its wrapper so `fromBrowserWindow` keeps working for windows this
 * module did not create. Nothing else in the application is required to hold a
 * window (the `chrome://gpu` info window and `winhelper.launchWindow` do not).
 *
 * The entry is the binding's lifetime: added when a wrapper binds a window,
 * removed when it releases it, which is the only place a managed window is
 * allowed to go away.
 */
const managedWindowsByWindow = new Map<BrowserWindow | BaseWindow, AnyManagedWindow>();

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

/**
 * Record that `managed` owns `wnd`, rooting both for as long as the binding
 * lives.
 *
 * The window is keyed out of the binding, never out of a weak map: a window
 * with no remaining reference is collected, and a collected window closes.
 */
export function associateWindow(managed: AnyManagedWindow, wnd: BrowserWindow | BaseWindow): void {
  managedWindowsByWindow.set(wnd, managed);
}

/** Release the binding, letting both the wrapper and the window be collected. */
export function dissociateWindow(wnd: BrowserWindow | BaseWindow): void {
  managedWindowsByWindow.delete(wnd);
}

/** Whether `wnd` is already wrapped, so it is not wrapped a second time. */
export function isWindowManaged(wnd: BrowserWindow | BaseWindow): boolean {
  return managedWindowsByWindow.has(wnd);
}

/** The wrapper that owns `wnd`, when one does. */
export function managedBrowserWindowFor(wnd: BrowserWindow): BrowserManagedWindow | undefined {
  return managedWindowsByWindow.get(wnd) as BrowserManagedWindow | undefined;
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
