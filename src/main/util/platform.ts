import { DesktopEnvironment, getDesktopEnvironment } from "@open-orpheus/window";

/**
 * The desktop environment this session runs under.
 *
 * Derived from the native display-server hooks, which only learn the answer
 * once a connection has been intercepted, so this is asked for rather than
 * captured: an early caller can still see `Unknown`.
 */
export function desktopEnvironment(): DesktopEnvironment {
  return getDesktopEnvironment();
}

/** Whether the session's display server is Wayland. */
export function isWayland(): boolean {
  return getDesktopEnvironment() === DesktopEnvironment.Wayland;
}

/** Whether the session's display server is X11. */
export function isX11(): boolean {
  return getDesktopEnvironment() === DesktopEnvironment.X11;
}
