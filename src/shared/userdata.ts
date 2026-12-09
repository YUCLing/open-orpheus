/** Canonical userdata keys. */
export const USERDATA = {
  /** Hex colors recently confirmed in the color picker, newest first. */
  kColorPickerHistory: "colorPicker.history",
  /** The session saved window placements belong to on Wayland. */
  kWindowPlacementSessionId: "window.placement.sessionId",
  /** Saved window bounds, keyed by the window's placement key. */
  kWindowPlacements: "window.placement.windows",
} as const;

/** Bounds of one window, relative to its display's work area. */
export interface WindowPlacementRecord {
  displayId: string;
  /** Window origin relative to the display's work area origin. */
  dx: number;
  dy: number;
  width: number;
  height: number;
}

/** Saved window bounds, keyed by the window's placement key. */
export type WindowPlacements = Record<string, WindowPlacementRecord>;

/** User values, keyed by their persisted name. */
export type Userdata = {
  [USERDATA.kColorPickerHistory]?: `#${string}`[];
  [USERDATA.kWindowPlacementSessionId]?: string;
  [USERDATA.kWindowPlacements]?: WindowPlacements;
};
