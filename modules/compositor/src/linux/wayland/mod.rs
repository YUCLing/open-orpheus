pub(crate) mod api;
mod codec;
mod dispatch;
pub(crate) mod interfaces;
pub(crate) mod inject;
pub(crate) mod layer_shell;
pub(crate) mod outputs;
mod pipeline;
pub(crate) mod services;
mod state;

#[cfg(test)]
mod test_support;

use std::os::fd::RawFd;

use crate::linux::Rect;

use super::proxy::api::{Cmsg, ConnectionHandler, Direction, Filtered, Protocol};

pub(super) use layer_shell::{
    ANCHOR_BOTTOM, ANCHOR_LEFT, ANCHOR_RIGHT, ANCHOR_TOP, KEYBOARD_NONE, LAYER_BACKGROUND,
    LAYER_BOTTOM, LAYER_OVERLAY, LAYER_TOP, LayerShellOptions,
};

pub(super) fn is_wayland() -> bool {
    state::is_wayland()
}

pub(super) fn layer_shell_version() -> Option<u32> {
    state::layer_shell_version()
}

/// Resize an existing layer surface.
pub(super) fn set_layer_size(window_id: &str, width: u32, height: u32) -> bool {
    if disable_display_server_hooks() {
        return false;
    }
    state::set_layer_size(window_id, width, height)
}

fn disable_display_server_hooks() -> bool {
    crate::linux::disable_display_server_hooks()
}

/// Whether the compositor gives this window keyboard focus.
pub(super) fn window_keyboard_focused(window_id: &str) -> bool {
    state::window_keyboard_focused(window_id)
}

/// The output a window's surface entered.
pub(super) fn window_output_display_id(window_id: &str) -> Option<u32> {
    state::window_output_display_id(window_id)
}

/// The compositor's name for an output, by the `Display.id` naming it.
pub(super) fn output_name(display_id: u32) -> Option<String> {
    state::output_name(display_id)
}

/// Register (or replace) the layer-shell policy for a managed window.
///
/// Validates the options first: a declaration the compositor would answer with
/// a protocol error must never reach the wire.
pub(super) fn set_layer_policy(window_id: &str, options: LayerShellOptions) -> bool {
    let options = options.with_defaults();
    if options.validate().is_err() {
        return false;
    }
    state::set_layer_policy(window_id, options)
}

/// Withdraw the layer-shell policy for a managed window.
pub(super) fn clear_layer_policy(window_id: &str) -> bool {
    state::clear_layer_policy(window_id)
}

/// Re-key everything the proxy knows about a window under another window id.
pub(super) fn transfer_window_state(from_id: &str, to_id: &str) -> bool {
    let role = state::transfer_window_role(from_id, to_id);
    let region = inject::transfer_input_region(from_id, to_id);
    let session = interfaces::session_management::transfer_window(from_id, to_id);
    role && region && session
}

/// Release everything the proxy recorded for a window that will not return.
///
/// Distinct from [`transfer_window_state`]: the window keeps nothing, so a
/// discarded wrapper cannot leave policy or region records behind.
pub(super) fn forget_window_state(window_id: &str) -> bool {
    state::clear_window_role(window_id);
    inject::forget_input_region(window_id);
    interfaces::session_management::forget_window(window_id);
    true
}

/// Whether `options` survive the defaults and the protocol's rules.
///
/// The same checks `set_layer_policy` applies, without storing anything: a
/// caller can be told its options are unsendable before a window exists to
/// attach them to.
pub(super) fn validate_layer_window(options: LayerShellOptions) -> bool {
    options.with_defaults().validate().is_ok()
}

/// Store the application-chosen session id and launch reason.
pub(super) fn configure_window_session(session_id: &str, reason: u32) -> bool {
    interfaces::session_management::configure(session_id, reason)
}

/// Register (or clear) the stable session name of a managed window.
pub(super) fn set_window_session_name(window_id: &str, name: Option<&str>) -> bool {
    interfaces::session_management::set_window_name(window_id, name)
}

/// Whether the application configured a session id.
pub(super) fn session_configured() -> bool {
    interfaces::session_management::is_configured()
}

/// Whether a live compositor advertises `xdg_session_manager_v1`.
pub(super) fn session_protocol_available() -> bool {
    interfaces::session_management::protocol_available()
}

/// Decorate a title with the managed window id the proxy keys windows on.
pub(super) fn decorate_title(id: &str, title: &str) -> String {
    interfaces::xdg_shell::decorate_title(id, title)
}

/// Register the listener that hears about windows whose layer role was refused.
pub(super) fn on_layer_shell_refused(cb: state::LayerShellRefusedCb) -> bool {
    state::on_layer_shell_refused(cb)
}

pub(super) fn send_xdg_toplevel_move() -> bool {
    inject::send_xdg_toplevel_move()
}

pub(super) fn set_input_region_rects(window_id: &str, rects: Option<&[Rect]>) -> bool {
    inject::set_input_region_rects(window_id, rects)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn set_popup_policy(
    target_window_id: &str,
    parent_window_id: &str,
    width: i32,
    height: i32,
    anchor: Option<(i32, i32)>,
    shadow_inset: i32,
    anchor_rect_width: Option<i32>,
) -> bool {
    state::set_popup_policy(
        target_window_id,
        parent_window_id,
        width,
        height,
        anchor,
        shadow_inset,
        anchor_rect_width,
    )
}

pub(super) fn clear_popup_policy(target_window_id: &str) -> bool {
    state::clear_popup_policy(target_window_id)
}

pub(super) fn window_is_activated(window_id: &str) -> bool {
    state::window_is_activated(window_id)
}

pub(super) fn window_is_popup(window_id: &str) -> bool {
    state::window_is_popup(window_id)
}

pub(super) fn window_pointer_position(window_id: &str) -> Option<(i32, i32)> {
    state::window_pointer_position(window_id)
}

pub(super) fn on_window_touch(
    window_id: &str,
    cb: impl FnOnce(i32, i32) + Send + 'static,
) -> Option<u32> {
    state::watch_window_touch(window_id, Box::new(cb))
}

pub(super) fn cancel_window_touch(token: u32) -> bool {
    state::cancel_window_touch(token)
}

pub(super) fn latest_press() -> Option<(String, i32, i32, bool, u32)> {
    state::latest_press()
}

/// How long ago the most recent pointer press landed in `window_id`.
pub(super) fn window_last_press_age_ms(window_id: &str) -> Option<u32> {
    state::window_last_press_age(window_id).map(|age| age.as_millis() as u32)
}

/// Whether a pointer is currently over `window_id`'s surface.
pub(super) fn window_pointer_inside(window_id: &str) -> bool {
    state::window_pointer_inside(window_id)
}

pub(super) fn on_next_pointer_axis(
    window_id: &str,
    cb: impl FnOnce(Option<u32>) + Send + 'static,
) -> Option<u32> {
    state::watch_next_pointer_axis(window_id, Box::new(cb))
}

pub(super) fn cancel_pointer_axis_watcher(token: u32) -> bool {
    state::cancel_pointer_axis_watcher(token)
}

pub(super) fn on_window_cursor_enter(
    window_id: &str,
    cb: impl FnOnce(Option<(i32, i32)>) + Send + 'static,
) -> Option<u32> {
    state::watch_window_cursor_enter(window_id, Box::new(cb))
}

pub(super) fn cancel_window_cursor_enter(token: u32) -> bool {
    state::cancel_window_cursor_enter(token)
}

fn on_new_connection(fd: RawFd) {
    state::IS_WAYLAND.set(true).ok();
    if let Some(m) = state::CONNS.get()
        && let Ok(mut map) = m.lock()
    {
        map.entry(fd).or_insert_with(state::WaylandConn::new);
    }
}

// region: Protocol registration

pub(crate) struct WaylandProtocol;

impl Protocol for WaylandProtocol {
    fn name(&self) -> &'static str {
        "wayland"
    }

    fn matches(&self, addr: *const libc::c_void, addrlen: u32) -> bool {
        codec::is_wayland_socket(addr, addrlen)
    }

    fn init(&self) {
        state::init_state();
    }

    fn shutdown(&self) {
        state::clear_state();
    }

    fn spawn(&self, app_fd: RawFd, _real_fd: RawFd) -> Box<dyn ConnectionHandler> {
        on_new_connection(app_fd);
        Box::new(WaylandHandler { fd: app_fd })
    }
}

struct WaylandHandler {
    fd: RawFd,
}

impl ConnectionHandler for WaylandHandler {
    fn filter(&mut self, dir: Direction, chunk: &[u8], cmsg: Option<Cmsg>) -> Option<Filtered> {
        pipeline::filter(self.fd, dir, chunk, cmsg)
    }

    fn on_close(&mut self) {
        state::on_close(self.fd);
    }
}
// endregion
