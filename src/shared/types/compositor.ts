/**
 * Which display protocol the session runs.
 *
 * Only Linux has a choice: Windows and macOS report [`Compositor.None`], and
 * Linux reports [`Compositor.Unknown`] until the display-server hooks have seen
 * a connection.
 */
export enum Compositor {
  /** Not a Linux session: there is no display-server proxy. */
  None = 0,
  Wayland = 1,
  X11 = 2,
  /** Linux, but the hooks have not seen a connection yet. */
  Unknown = 3,
}
