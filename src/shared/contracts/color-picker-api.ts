export interface Color {
  hexString: `#${string}`;
  rgb: { r: number; g: number; b: number };
  hsl: { h: number; s: number; l: number };
}

export interface ColorPickerContract {
  initialValue(): Promise<`#${string}`>;
  /** Report every color change, including the initial color, to the main process. */
  onColorChange(value: Color): Promise<void>;
  save(value: Color): Promise<void>;
}
