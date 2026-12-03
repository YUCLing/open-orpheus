import { Display, screen } from "electron";
import { getUniqueDisplayId } from "@open-orpheus/window";

import { isX11 } from "./platform";

export function getDisplayUniqueId(display: Display): string {
  if (isX11()) return String(display.id);
  try {
    const id = getUniqueDisplayId(display.id);
    return id ?? String(display.id);
  } catch {
    return String(display.id);
  }
}

export function displayFromUniqueId(id: string | null): Display | null {
  if (!id) return null;
  return screen.getAllDisplays().find((v) => getDisplayUniqueId(v) === id) ?? null;
}
