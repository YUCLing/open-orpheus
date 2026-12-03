import { Compositor } from "@shared/types/compositor";

import { getCompositor } from "../window/bindings";

export { Compositor, getCompositor };

/** Whether the session's display server is Wayland. */
export function isWayland(): boolean {
  return getCompositor() === Compositor.Wayland;
}

/** Whether the session's display server is X11. */
export function isX11(): boolean {
  return getCompositor() === Compositor.X11;
}
