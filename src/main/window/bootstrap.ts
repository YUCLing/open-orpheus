import { app } from "electron";

import { events as lifecycleEvents, registerShutdownFinalizer } from "../lifecycle";
import { isWayland } from "../util/platform";
import { SimpleManagedWindow } from "./managed/SimpleManagedWindow";
import { drainWindowCallbacks, onLayerShellRoleRefused } from "./native";
import { isWindowManaged, managedWindowById, managedWindows } from "./registry";

/**
 * Application-wide window hooks.
 *
 * This module exists for its import side effects and is imported by
 * `src/main.ts` alone. The managed-window classes themselves stay free of them,
 * so a module (or a test) can wrap one window without starting a timer or
 * subscribing to application events.
 */

/** Reap completed native callbacks on the JS thread, including while idle. */
const CALLBACK_REAP_INTERVAL_MS = 50;

// A callback can retire just after its final cancellation. Reap independently
// of new menu activity; this timer must not keep the application alive.
const callbackReaper = setInterval(() => drainWindowCallbacks(), CALLBACK_REAP_INTERVAL_MS);
callbackReaper.unref();
// Keep reaping while shutdown tasks dispose their resources. A finalizer also
// runs on signal-driven app.exit(), and cannot be skipped by the task deadline.
registerShutdownFinalizer({
  name: "window-callbacks",
  run: () => {
    clearInterval(callbackReaper);
    drainWindowCallbacks();
  },
});

/**
 * Take every window off screen as soon as the app starts shutting down, so the
 * app looks closed while the shutdown tasks run.
 *
 * The raw `BrowserWindow` is hidden rather than the wrapper, because
 * `OnDemandWindow.hide()` is the explicit dismiss and closes the window
 * outright. Hiding still reaches the wrapper through Electron's `hide` event,
 * which is why `OnDemandWindow.onWindowHidden` declines to destroy while the
 * app is quitting. The final `app.quit()` does the real teardown.
 */
lifecycleEvents.on("quitting", () => {
  for (const ref of managedWindows) {
    ref.deref()?.window?.hide();
  }
});

app.on("browser-window-created", (event, wnd) => {
  setImmediate(() => {
    // A short-lived probe may already have closed and released its binding.
    if (wnd.isDestroyed() || isWindowManaged(wnd)) return;
    // A window the application did not create. Managed windows are bound
    // synchronously by `createBrowserWindow`, so this is only a safety net.
    new SimpleManagedWindow(wnd);
  });
});

// A window whose layer-shell role was refused can only be fixed by re-creating
// it, so the native layer's report has to reach the application. Registered
// once, when the session is known.
void app.whenReady().then(() => {
  if (!isWayland()) return;
  onLayerShellRoleRefused((windowId: string) => {
    const managed = managedWindowById(windowId);
    const wnd = managed?.window;
    if (managed && wnd) void managed.emit("layerShellRefused", wnd);
  });
});
