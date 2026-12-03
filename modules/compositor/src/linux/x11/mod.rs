mod codec;
mod pipeline;
mod replies;
mod sequence;
pub(crate) mod services;
pub(crate) mod api;
pub(crate) mod modules;
pub(crate) mod request;
mod state;

use std::os::fd::RawFd;
use std::sync::{Arc, Mutex};

use crate::linux::Rect;

use super::proxy::api::{Cmsg, ConnectionHandler, Direction, Filtered, Protocol, Sink};

pub(super) fn is_x11() -> bool {
    state::is_x11()
}

pub(super) fn send_net_wm_moveresize_move(window: u32) -> bool {
    let Some(handle) = X11Handle::active() else {
        return false;
    };
    handle
        .with_state(|conn, sink| services::inject::move_window(conn, sink, window))
        .unwrap_or(false)
}

pub(super) fn set_input_region_rects(window: u32, rects: Option<&[Rect]>) -> bool {
    let Some(handle) = X11Handle::active() else {
        return false;
    };
    handle
        .with_state(|conn, sink| services::inject::set_input_region(conn, sink, window, rects))
        .unwrap_or(false)
}

/// Put `window` in the desktop layer (see [`services::inject::set_window_as_background`]).
pub(super) fn set_window_as_background(window: u32) -> bool {
    let Some(handle) = X11Handle::active() else {
        return false;
    };
    handle
        .with_state(|conn, sink| services::inject::set_window_as_background(conn, sink, window))
        .unwrap_or(false)
}

pub(super) fn query_pointer(window: u32) -> Option<(i16, i16)> {
    services::inject::query_pointer(window)
}

fn on_new_connection(fd: RawFd) {
    state::update_last_active_fd(fd);
    state::IS_X11.set(true).ok();
    if let Some(m) = state::X11_CONNS.get()
        && let Ok(mut map) = m.lock()
    {
        let mut conn = state::X11Conn::new();
        modules::connection_opened(&mut conn);
        map.insert(fd, conn);
    }
}

/// Handle to the active X11 connection, used by the public injection APIs.
pub(crate) struct X11Handle {
    fd: RawFd,
    sink: Sink,
}

impl X11Handle {
    pub(crate) fn active() -> Option<Self> {
        let fd = state::last_active_fd()?;
        let sink = super::proxy::sink_for(fd)?;
        Some(Self { fd, sink })
    }

    /// Run `f` while holding the write lock and the connection state mutex,
    /// preserving the write_lock → X11_CONNS lock order.
    pub(crate) fn with_state<T>(
        &self,
        f: impl FnOnce(&mut state::X11Conn, &Sink) -> T,
    ) -> Option<T> {
        let _guard = self.sink.write_lock.as_ref()?.lock().ok()?;
        let m = state::X11_CONNS.get()?;
        let mut map = m.lock().ok()?;
        let conn = map.get_mut(&self.fd)?;
        Some(f(conn, &self.sink))
    }
}

// region: Protocol registration

pub(crate) struct X11Protocol;

impl Protocol for X11Protocol {
    fn name(&self) -> &'static str {
        "x11"
    }

    fn matches(&self, addr: *const libc::c_void, addrlen: u32) -> bool {
        codec::is_x11_socket(addr, addrlen)
    }

    fn init(&self) {
        state::init_state();
    }

    fn shutdown(&self) {
        state::clear_state();
    }

    fn spawn(&self, app_fd: RawFd, _real_fd: RawFd) -> Box<dyn ConnectionHandler> {
        on_new_connection(app_fd);
        Box::new(X11Handler { fd: app_fd })
    }
}

struct X11Handler {
    fd: RawFd,
}

impl ConnectionHandler for X11Handler {
    fn filter(&mut self, dir: Direction, chunk: &[u8], cmsg: Option<Cmsg>) -> Option<Filtered> {
        match dir {
            Direction::Outbound => pipeline::feed_outbound(self.fd, chunk, cmsg),
            Direction::Inbound => pipeline::feed_inbound(self.fd, chunk, cmsg),
        }
    }

    fn on_close(&mut self) {
        state::on_close(self.fd);
    }

    fn write_lock(&self) -> Option<Arc<Mutex<()>>> {
        state::server_write_lock(self.fd)
    }
}
// endregion
