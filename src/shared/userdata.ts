/** Canonical userdata keys. */
export const USERDATA = {
  /** Hex colors recently confirmed in the color picker, newest first. */
  kColorPickerHistory: "colorPicker.history",
} as const;

/** User values, keyed by their persisted name. */
export type Userdata = {
  [USERDATA.kColorPickerHistory]?: `#${string}`[];
};
