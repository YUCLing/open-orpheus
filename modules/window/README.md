# window

Native window operations that Electron does not expose, for macOS and Windows:
`dragWindow`, `setWindowAsBackground` and `getUniqueDisplayId`.

Linux is deliberately not built here. On Linux all three calls are backed by
the display-server proxy — `xdg_toplevel.move`, `_NET_WM_MOVERESIZE` and
`wl_output.name` all need the connection the proxy sits on — so they live in
[`@open-orpheus/compositor`](../compositor/README.md) instead. The application
picks the implementation per platform in `src/main/native`, and call sites see
one function either way.

The crate is gated with `#![cfg(any(target_os = "macos", windows))]`, so
`cargo clippy --workspace` on Linux compiles an empty library instead of the
platform modules.
