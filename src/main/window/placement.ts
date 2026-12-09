import { randomUUID } from "node:crypto";

import { screen } from "electron";
import type { BrowserWindow, BrowserWindowConstructorOptions, Display, Rectangle } from "electron";

import { USERDATA } from "@shared/userdata";
import type { WindowPlacementRecord, WindowPlacements } from "@shared/userdata";

import { kv } from "../userdata";
import { registerShutdownTask } from "../lifecycle";
import { getDisplayUniqueId } from "../util/display";
import { isWayland, isX11 } from "../util/platform";
import {
  configureWindowSession,
  getWindowSessionCapability,
  setWindowSessionName,
} from "./bindings";

/**
 * Window placement across application sessions.
 *
 * On Wayland the compositor owns the state: the native proxy associates named
 * toplevels with an `xdg-session-management` session, and this module only
 * supplies the stable session id and window names. Everywhere else the app
 * stores normal bounds in the userdata store and applies them before each
 * window is constructed.
 *
 * Placement assumes only one process is running. The application's
 * single-instance guard provides that; when `OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE`
 * bypasses it, placement is disabled entirely.
 */

const SAVE_DEBOUNCE_MS = 300;
const MIN_VISIBLE_PX = 64;
const MAX_SESSION_ID_BYTES = 1024;

export type PlacementKind = "wayland-session" | "local-bounds" | "disabled";

export interface WindowPlacementBackend {
  readonly kind: PlacementKind;
  /** Called before the window exists; returns the options to construct it with. */
  prepare(
    windowId: string,
    key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions;
  /** Record the window's current normal bounds. */
  save(key: string, window: BrowserWindow): void;
  /** The wrapper will not use this window id again. */
  release(windowId: string, key: string): void;
}

// #region Pure geometry

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Fit a stored record into a display, keeping at least a strip of the frame
 * visible. The saved size is clamped to the work area; the saved offset is
 * preserved as far as the work area allows.
 */
export function fitBoundsToDisplay(
  record: Pick<WindowPlacementRecord, "dx" | "dy" | "width" | "height">,
  display: Display
): Rectangle {
  const work = display.workArea;
  const width = clamp(Math.round(record.width), 1, Math.max(1, work.width));
  const height = clamp(Math.round(record.height), 1, Math.max(1, work.height));
  const x = clamp(
    work.x + Math.round(record.dx),
    work.x - width + MIN_VISIBLE_PX,
    work.x + Math.max(0, work.width - MIN_VISIBLE_PX)
  );
  const y = clamp(
    work.y + Math.round(record.dy),
    work.y,
    work.y + Math.max(0, work.height - MIN_VISIBLE_PX)
  );
  return { x, y, width, height };
}

/**
 * Resolve a record against the current display topology.
 *
 * The display the window was saved on wins, even if it moved or changed
 * resolution. If it is gone, the primary display is used; if there is no
 * display at all the caller keeps its own defaults.
 */
export function resolvePlacement(
  record: WindowPlacementRecord,
  displays: readonly Display[],
  primary: Display | undefined
): Rectangle | null {
  if (displays.length === 0) return null;
  const display =
    displays.find((candidate) => getDisplayUniqueId(candidate) === record.displayId) ??
    primary ??
    displays[0];
  return fitBoundsToDisplay(record, display);
}

// #endregion
// #region Persisted state

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SESSION_ID_BYTES &&
    !value.includes("\0")
  );
}

function readPlacementRecord(value: unknown): WindowPlacementRecord | null {
  if (!isRecord(value)) return null;
  const { displayId, dx, dy, width, height } = value;
  if (typeof displayId !== "string" || displayId.length === 0) return null;
  if (![dx, dy, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) {
    return null;
  }
  if ((width as number) <= 0 || (height as number) <= 0) return null;
  return {
    displayId,
    dx: dx as number,
    dy: dy as number,
    width: width as number,
    height: height as number,
  };
}

function readPlacements(value: unknown): WindowPlacements {
  const placements: WindowPlacements = {};
  if (!isRecord(value)) return placements;
  for (const [key, entry] of Object.entries(value)) {
    const record = readPlacementRecord(entry);
    if (record) placements[key] = record;
  }
  return placements;
}

async function loadPlacements(): Promise<void> {
  try {
    placements = readPlacements(await kv.get(USERDATA.kWindowPlacements));
  } catch (error) {
    LOGGER.warn(
      { key: USERDATA.kWindowPlacements, err: error },
      "Failed to read window placements"
    );
  }
}

async function loadSessionId(): Promise<string> {
  try {
    const stored = await kv.get(USERDATA.kWindowPlacementSessionId);
    if (validSessionId(stored)) return stored;
  } catch (error) {
    LOGGER.warn(
      { key: USERDATA.kWindowPlacementSessionId, err: error },
      "Failed to read the window session id"
    );
  }

  const sessionId = randomUUID();
  try {
    await kv.set(USERDATA.kWindowPlacementSessionId, sessionId);
  } catch (error) {
    LOGGER.warn(
      { key: USERDATA.kWindowPlacementSessionId, err: error },
      "Failed to save the window session id"
    );
  }
  return sessionId;
}

let placements: WindowPlacements = {};
let pendingPlacements: WindowPlacements | null = null;
let writeChain: Promise<void> = Promise.resolve();
let saveTimer: NodeJS.Timeout | null = null;

function schedulePersist(): void {
  pendingPlacements = { ...placements };
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushWindowPlacement();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

/**
 * Write the latest placement snapshot, then resolve.
 *
 * Writes are chained so a flush that arrives while another write is in flight
 * waits for it, and for any snapshot that landed meanwhile. A failed write is
 * logged and dropped: window placement must never keep the app from working.
 */
export function flushWindowPlacement(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const next = pendingPlacements;
  pendingPlacements = null;
  if (next !== null) {
    writeChain = writeChain
      .then(() => kv.set(USERDATA.kWindowPlacements, next))
      .then(() => {})
      .catch((error) => {
        LOGGER.warn({ err: error }, "Failed to save window placements");
      });
  }
  return writeChain;
}

// #endregion

// #region Backends

class DisabledPlacement implements WindowPlacementBackend {
  readonly kind = "disabled" as const;

  prepare(
    _windowId: string,
    _key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions {
    return options;
  }

  save(): void {}
  release(): void {}
}

class WaylandPlacement implements WindowPlacementBackend {
  readonly kind = "wayland-session" as const;

  prepare(
    windowId: string,
    key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions {
    // The name must exist before the window — and therefore its toplevel —
    // does. The proxy reads it when the decorated title arrives.
    if (!setWindowSessionName(windowId, key)) {
      LOGGER.warn({ windowId, key }, "Window session name could not be registered");
    }
    return options;
  }

  save(): void {}

  release(): void {
    // Keep the name. A window that is hidden and shown again reuses the same
    // managed id, and clearing the name here could race the replacement
    // window's registration. The name is dropped by `forgetWindowState` when
    // the wrapper is discarded for good.
  }
}

class LocalPlacement implements WindowPlacementBackend {
  readonly kind = "local-bounds" as const;

  prepare(
    _windowId: string,
    key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions {
    const record = placements[key];
    if (!record) return options;
    try {
      const displays = screen.getAllDisplays();
      const bounds = resolvePlacement(record, displays, screen.getPrimaryDisplay());
      if (!bounds) return options;
      return { ...options, ...bounds };
    } catch (error) {
      LOGGER.warn({ key, err: error }, "Saved window placement could not be resolved");
      return options;
    }
  }

  save(key: string, window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    try {
      const bounds = window.getNormalBounds();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const display = screen.getDisplayMatching(bounds);
      placements[key] = {
        displayId: getDisplayUniqueId(display),
        dx: bounds.x - display.workArea.x,
        dy: bounds.y - display.workArea.y,
        width: bounds.width,
        height: bounds.height,
      };
      schedulePersist();
    } catch (error) {
      LOGGER.warn({ key, err: error }, "Window placement could not be recorded");
    }
  }

  release(): void {
    void flushWindowPlacement();
  }
}

const disabledPlacement = new DisabledPlacement();
let backend: WindowPlacementBackend = disabledPlacement;
let initialized = false;

function selectBackend(): WindowPlacementBackend {
  if (isWayland()) return new WaylandPlacement();
  if (isX11()) return new LocalPlacement();
  // Detection comes from an intercepted connection, so it can still be
  // `Unknown` at this point. Prefer not to write x/y that Wayland would ignore.
  if (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland") {
    return new WaylandPlacement();
  }
  return new LocalPlacement();
}

/** The placement backend for this process. Never `null`; disabled before init. */
export function getWindowPlacement(): WindowPlacementBackend {
  return backend;
}

/**
 * Load the saved placement state and pick the backend. Must run after
 * `app.ready` and before the first opted-in window is constructed.
 */
export async function initializeWindowPlacement(): Promise<void> {
  if (initialized) return;
  initialized = true;

  if ("OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE" in process.env) {
    LOGGER.info("Window placement is disabled when single-instance protection is bypassed");
    backend = disabledPlacement;
    return;
  }

  backend = selectBackend();

  if (backend.kind === "wayland-session") {
    const sessionId = await loadSessionId();

    // The native side creates the compositor session lazily, on the first named
    // toplevel, so the id only has to be in place before a window exists.
    if (!configureWindowSession(sessionId, "Launch")) {
      LOGGER.debug("Window session management is unavailable; placement stays local");
    }
  } else {
    await loadPlacements();
  }

  registerShutdownTask({
    name: "window-placement",
    timeoutMs: 1000,
    run: () => flushWindowPlacement(),
  });

  const capability = getWindowSessionCapability();
  LOGGER.info(
    {
      backend: backend.kind,
      sessionSupported: capability.supported,
      sessionReason: capability.reason ?? null,
    },
    "Window placement initialized"
  );
}

// #endregion

/**
 * Internal hooks for tests. Not part of the placement contract.
 */
export const __testing = {
  fitBoundsToDisplay,
  resolvePlacement,
  get placements() {
    return placements;
  },
  reset(): void {
    initialized = false;
    backend = disabledPlacement;
    placements = {};
    pendingPlacements = null;
    writeChain = Promise.resolve();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  },
};
