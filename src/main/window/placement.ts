import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { screen } from "electron";
import type { BrowserWindow, BrowserWindowConstructorOptions, Display, Rectangle } from "electron";

import { data as dataDir } from "../folders";
import { registerShutdownTask } from "../lifecycle";
import { getDisplayUniqueId } from "../util/display";
import { isFileNotFound } from "../util/fs";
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
 * stores normal bounds in one small JSON file and applies them before each
 * window is constructed.
 *
 * Placement assumes only one process is running. The application's
 * single-instance guard provides that; when `OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE`
 * bypasses it, placement is disabled entirely.
 */

const DOCUMENT_SCHEMA = 1;
const SAVE_DEBOUNCE_MS = 300;
const MIN_VISIBLE_PX = 64;
const MAX_SESSION_ID_BYTES = 1024;

const placementPath = join(dataDir, "window-placement.json");

export type PlacementKind = "wayland-session" | "local-bounds" | "disabled";

export interface WindowPlacementBackend {
  readonly kind: PlacementKind;
  /** Called before the window exists; returns the options to construct it with. */
  prepare(
    windowId: string,
    key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions;
  /** Called once the window is bound. */
  bind(windowId: string, key: string, window: BrowserWindow): void;
  /** Record the window's current normal bounds. */
  save(key: string, window: BrowserWindow): void;
  /** The wrapper will not use this window id again. */
  release(windowId: string, key: string): void;
  flush(): Promise<void>;
}

interface PlacementRecord {
  schema: 1;
  displayId: string;
  /** Window origin relative to the display's work area origin. */
  dx: number;
  dy: number;
  width: number;
  height: number;
  updatedAt: number;
}

interface PlacementDocument {
  schema: 1;
  sessionId: string;
  windows: Record<string, PlacementRecord>;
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
  record: Pick<PlacementRecord, "dx" | "dy" | "width" | "height">,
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
  record: PlacementRecord,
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
// #region JSON document

function emptyDocument(): PlacementDocument {
  return { schema: DOCUMENT_SCHEMA, sessionId: "", windows: {} };
}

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

function readPlacementRecord(value: unknown): PlacementRecord | null {
  if (!isRecord(value)) return null;
  const { displayId, dx, dy, width, height, updatedAt } = value;
  if (typeof displayId !== "string" || displayId.length === 0) return null;
  if (![dx, dy, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) {
    return null;
  }
  if ((width as number) <= 0 || (height as number) <= 0) return null;
  return {
    schema: DOCUMENT_SCHEMA,
    displayId,
    dx: dx as number,
    dy: dy as number,
    width: width as number,
    height: height as number,
    updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0,
  };
}

function readDocument(value: unknown): PlacementDocument | null {
  if (!isRecord(value) || value.schema !== DOCUMENT_SCHEMA) return null;
  const windows: Record<string, PlacementRecord> = {};
  if (isRecord(value.windows)) {
    for (const [key, entry] of Object.entries(value.windows)) {
      const record = readPlacementRecord(entry);
      if (record) windows[key] = record;
    }
  }
  return {
    schema: DOCUMENT_SCHEMA,
    sessionId: validSessionId(value.sessionId) ? value.sessionId : "",
    windows,
  };
}

async function loadDocument(): Promise<PlacementDocument> {
  try {
    const parsed: unknown = JSON.parse(await readFile(placementPath, "utf8"));
    const document = readDocument(parsed);
    if (document) return document;
    LOGGER.warn({ path: placementPath }, "Ignoring an unsupported window placement document");
  } catch (error) {
    if (!isFileNotFound(error)) {
      LOGGER.warn({ path: placementPath, err: error }, "Failed to read window placement");
    }
  }
  return emptyDocument();
}

let document: PlacementDocument = emptyDocument();
let pending: PlacementDocument | null = null;
let writer: Promise<void> = Promise.resolve();
let flushChain: Promise<void> = Promise.resolve();
let saveTimer: NodeJS.Timeout | null = null;

function cloneDocument(): PlacementDocument {
  return {
    schema: DOCUMENT_SCHEMA,
    sessionId: document.sessionId,
    windows: { ...document.windows },
  };
}

function schedulePersist(): void {
  pending = cloneDocument();
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushWindowPlacement();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

async function writeDocument(next: PlacementDocument): Promise<void> {
  const temporary = `${placementPath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temporary, placementPath);
}

async function writePending(): Promise<void> {
  await writer;
  while (pending) {
    const next = pending;
    pending = null;
    writer = writeDocument(next).catch((error) => {
      LOGGER.warn({ path: placementPath, err: error }, "Failed to save window placement");
    });
    await writer;
  }
}

/**
 * Write every snapshot queued so far, then resolve.
 *
 * Calls are queued behind one another. A caller that arrives while a write is
 * in flight therefore waits for that write and any snapshots it produces,
 * instead of observing an empty `pending` and resolving before the save lands.
 * A failed write is logged and dropped: window placement must never keep the
 * app from working.
 */
export function flushWindowPlacement(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const run = flushChain.then(writePending);
  flushChain = run.catch(() => {});
  return run;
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

  bind(): void {}
  save(): void {}
  release(): void {}
  async flush(): Promise<void> {}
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

  bind(): void {}

  save(): void {}

  release(): void {
    // Keep the name. A window that is hidden and shown again reuses the same
    // managed id, and clearing the name here could race the replacement
    // window's registration. The name is dropped by `forgetWindowState` when
    // the wrapper is discarded for good.
  }

  async flush(): Promise<void> {}
}

class LocalPlacement implements WindowPlacementBackend {
  readonly kind = "local-bounds" as const;

  prepare(
    _windowId: string,
    key: string,
    options: BrowserWindowConstructorOptions
  ): BrowserWindowConstructorOptions {
    const record = document.windows[key];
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

  bind(): void {}

  save(key: string, window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    try {
      const bounds = window.getNormalBounds();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const display = screen.getDisplayMatching(bounds);
      document.windows[key] = {
        schema: DOCUMENT_SCHEMA,
        displayId: getDisplayUniqueId(display),
        dx: bounds.x - display.workArea.x,
        dy: bounds.y - display.workArea.y,
        width: bounds.width,
        height: bounds.height,
        updatedAt: Date.now(),
      };
      schedulePersist();
    } catch (error) {
      LOGGER.warn({ key, err: error }, "Window placement could not be recorded");
    }
  }

  release(): void {
    void flushWindowPlacement();
  }

  flush(): Promise<void> {
    return flushWindowPlacement();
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

export function isWindowPlacementReady(): boolean {
  return initialized && backend.kind !== "disabled";
}

/**
 * Load the saved document and pick the backend. Must run after `app.ready` and
 * before the first opted-in window is constructed.
 */
export async function initializeWindowPlacement(): Promise<void> {
  if (initialized) return;
  initialized = true;

  if ("OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE" in process.env) {
    LOGGER.info("Window placement is disabled when single-instance protection is bypassed");
    backend = disabledPlacement;
    return;
  }

  document = await loadDocument();
  if (!document.sessionId) {
    document.sessionId = randomUUID();
  }
  pending = cloneDocument();
  await flushWindowPlacement();

  // The native side creates the compositor session lazily, on the first named
  // toplevel, so the id only has to be in place before a window exists.
  if (!configureWindowSession(document.sessionId, "Launch")) {
    LOGGER.debug("Window session management is unavailable; placement stays local");
  }

  backend = selectBackend();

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
  get document() {
    return document;
  },
  get backend() {
    return backend;
  },
  reset(): void {
    initialized = false;
    backend = disabledPlacement;
    document = emptyDocument();
    pending = null;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  },
};
