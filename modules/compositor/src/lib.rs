#![cfg(target_os = "linux")]
#![deny(clippy::all)]

use napi::{
    Env, Result, Task, Unknown,
    bindgen_prelude::{Array, AsyncTask, FnArgs, Function},
};
use napi_derive::napi;

pub mod linux;

/// The stacking layer a layer surface is placed in, bottom-most first.
#[napi(string_enum)]
pub enum LayerShellLayer {
    Background,
    Bottom,
    Top,
    Overlay,
}

/// Why the application asks the compositor for a session.
#[napi(string_enum)]
pub enum WindowSessionReason {
    /// A normal application launch. This is the default.
    Launch,
    /// The application is recovering from a crash.
    Recover,
    /// The application is part of a restored session.
    SessionRestore,
}

/// Layer-shell state for a window the application is about to create.
///
/// With an owner, applied only to that managed window; without one, applied to
/// the next eligible toplevel. Declare it before the window (or its surface) is
/// brought into existence. A declaration without size or anchors covers the output.
#[napi(object)]
pub struct LayerShellOptions {
    /// Purpose of the surface, e.g. `"open-orpheus-menu"`. Required.
    pub namespace: String,
    /// Defaults to the top layer.
    #[napi(ts_type = "'Background' | 'Bottom' | 'Top' | 'Overlay'")]
    pub layer: Option<LayerShellLayer>,
    /// The `Display.id` of the output to create the layer surface on.
    ///
    /// Electron's `Display.id` is the Wayland registry global name, so it can
    /// be passed through unchanged. Omit it to let the compositor choose.
    pub output: Option<u32>,
    pub anchor_top: Option<bool>,
    pub anchor_bottom: Option<bool>,
    pub anchor_left: Option<bool>,
    pub anchor_right: Option<bool>,
    /// Surface size in surface-local coordinates. `0` lets the compositor
    /// decide, which requires the two opposite anchors on that axis.
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub margin_top: Option<i32>,
    pub margin_right: Option<i32>,
    pub margin_bottom: Option<i32>,
    pub margin_left: Option<i32>,
    /// `-1` ignore other surfaces, `0` avoid them, `>0` reserve space.
    pub exclusive_zone: Option<i32>,
    /// `0` none, `1` exclusive, `2` on demand (needs layer shell v4).
    pub keyboard_interactivity: Option<u32>,
}

/// Release completed native input callbacks on the JavaScript thread.
#[napi]
pub fn drain_window_callbacks() {
    linux::reap_retired_releases();
}

/// Set regions that the window is used to receive inputs.
#[napi]
pub fn set_input_region(
    #[napi(ts_arg_type = "string | Buffer")] window_handle: Unknown,
    #[napi(ts_arg_type = "{ x: number, y: number, w: number, h: number }[] | null")] rects: Option<
        Array,
    >,
) -> Result<bool> {
    use crate::linux::set_input_region as set_input_region_impl;
    set_input_region_impl(window_handle, rects)
}

/// Attach the managed window id to a title, the way the proxy expects it.
///
/// The id is encoded as zero-width characters in front of the real title, one
/// bit per character. Nothing that renders a title paints them, whether that is
/// a compositor's server-side decoration or Chromium's own frame, so the id is
/// invisible everywhere while the proxy can still decode it and forward only the
/// title. `ManagedWindow` writes titles through this and nothing else writes
/// them at all.
#[napi]
pub fn decorate_window_title(id: String, title: String) -> String {
    crate::linux::decorate_title(&id, &title)
}

/// Listen for windows whose layer-shell role was refused.
///
/// A compositor never releases a surface's role, so a window whose surface is
/// already an ordinary toplevel can never become a layer surface. The callback
/// gets the custom window id that was refused; the application has to re-create
/// that window (a new surface) for the role to apply.
///
/// Only for Wayland on Linux.
#[napi]
pub fn on_layer_shell_role_refused(
    env: Env,
    #[napi(ts_arg_type = "(windowId: string) => void")] callback: Function<String, ()>,
) -> Result<()> {
    use crate::linux::on_layer_shell_role_refused as on_layer_shell_role_refused_impl;
    on_layer_shell_role_refused_impl(env, callback)
}

pub struct CaptureCursorTask {
    window_id: String,
    timeout_ms: u32,
}

impl Task for CaptureCursorTask {
    type Output = Option<(i32, i32)>;
    type JsValue = Option<Vec<i32>>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(linux::capture_cursor_enter(
            self.window_id.clone(),
            self.timeout_ms,
        ))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.map(|(x, y)| vec![x, y]))
    }
}

/// Capture the first pointer enter on an existing managed window surface.
#[napi(ts_return_type = "Promise<[number, number] | null>")]
pub fn capture_cursor_enter(window_id: String, timeout_ms: u32) -> AsyncTask<CaptureCursorTask> {
    AsyncTask::new(CaptureCursorTask {
        window_id,
        timeout_ms,
    })
}

/// Register the intent to present `target_window_id` as an xdg_popup of
/// `parent_window_id`, with the size the renderer measured.
///
/// Identified by managed window id, like the layer-shell policy: the role is
/// decided when the decorated title names the window, and everything the
/// positioner needs (the parent's surface, the anchor, the object id) is
/// resolved then. Omit the anchor to use the last pointer-button position on
/// the parent. `shadow_inset` excludes transparent client-side shadow margins
/// from the window geometry. Returns whether the intent was accepted.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn set_window_popup_policy(
    target_window_id: String,
    parent_window_id: String,
    width: i32,
    height: i32,
    anchor_x: Option<i32>,
    anchor_y: Option<i32>,
    shadow_inset: Option<i32>,
    anchor_rect_width: Option<i32>,
) -> bool {
    linux::set_popup_policy(
        target_window_id,
        parent_window_id,
        width,
        height,
        anchor_x,
        anchor_y,
        shadow_inset,
        anchor_rect_width,
    )
}

/// Withdraw a popup policy the window will not use after all.
#[napi]
pub fn clear_window_popup_policy(target_window_id: String) -> bool {
    linux::clear_popup_policy(target_window_id)
}

#[napi(object)]
pub struct WindowPointerPosition {
    pub x: i32,
    pub y: i32,
}

/// Invoke once when a touch press lands in a managed window.
#[napi]
pub fn capture_window_touch(
    window_id: String,
    #[napi(ts_arg_type = "(x: number, y: number) => void")] callback: Function<
        FnArgs<(i32, i32)>,
        (),
    >,
) -> Result<u32> {
    linux::capture_window_touch(window_id, callback)
}

#[napi]
pub fn cancel_window_touch(token: u32) -> bool {
    linux::cancel_window_touch(token)
}

/// Current pointer position inside a window surface, when the pointer is over it.
#[napi]
pub fn get_pointer_position(window_id: String) -> Option<WindowPointerPosition> {
    linux::window_pointer_position(window_id).map(|(x, y)| WindowPointerPosition { x, y })
}

#[napi(object)]
pub struct LatestWindowPress {
    pub window_id: String,
    pub x: i32,
    pub y: i32,
    pub touch: bool,
    pub age_ms: u32,
}

/// Latest mouse/touch press across all tracked windows, if any.
#[napi]
pub fn latest_window_press() -> Option<LatestWindowPress> {
    linux::latest_window_press().map(|(window_id, x, y, touch, age_ms)| LatestWindowPress {
        window_id,
        x,
        y,
        touch,
        age_ms,
    })
}

/// Whether the window's Wayland surface was converted to an xdg_popup.
#[napi]
pub fn is_window_wayland_popup(window_id: String) -> bool {
    linux::is_window_wayland_popup(window_id)
}

/// Whether the compositor currently reports the window's toplevel as activated.
#[napi]
pub fn is_window_activated(window_id: String) -> bool {
    linux::is_window_activated(window_id)
}

/// How long ago the most recent pointer button press landed in this window.
///
/// `undefined` when that press was somewhere else, or there was none. A caller
/// can use it to tell a click that just happened here from a press that merely
/// happened at some point in the past.
#[napi]
pub fn window_last_press_age_ms(window_id: String) -> Option<u32> {
    linux::window_last_press_age_ms(window_id)
}

/// Whether a pointer is currently over this window's surface.
#[napi]
pub fn is_window_pointer_inside(window_id: String) -> bool {
    linux::window_pointer_inside(window_id)
}

/// Whether the active Wayland hooks allow a native popup attempt.
///
/// Independent of the desktop name. This does not guarantee that a particular
/// window can become a popup: arming still requires a tracked parent, anchor
#[napi(object)]
pub struct PopupCapability {
    pub supported: bool,
    pub reason: Option<String>,
}

#[napi(object)]
pub struct WindowSessionCapability {
    pub supported: bool,
    /// `"hooks-disabled"`, `"not-wayland"`, `"not-configured"` or
    /// `"protocol-unavailable"` when unsupported.
    pub reason: Option<String>,
}

/// Native popup capability.
#[napi]
pub fn get_popup_capability() -> PopupCapability {
    let (supported, reason) = linux::popup_capability();
    PopupCapability { supported, reason }
}

/// Whether native xdg_popup conversion is available.
/// data and a reusable object ID. Callers must retain an overlay fallback.
#[napi]
pub fn supports_native_wayland_popup() -> bool {
    linux::supports_native_wayland_popup()
}

/// Invoke once when a Wayland pointer-axis event reaches this window's client.
#[napi]
pub fn capture_window_next_pointer_axis(
    window_id: String,
    #[napi(ts_arg_type = "(axis: number) => void")] callback: Function<FnArgs<(u32,)>, ()>,
) -> Result<u32> {
    linux::capture_window_next_pointer_axis(window_id, callback)
}

/// Cancel a pending pointer-axis capture.
#[napi]
pub fn cancel_window_pointer_axis_capture(token: u32) -> bool {
    linux::cancel_window_pointer_axis_capture(token)
}

/// Gets the position of the cursor
///
/// Only for X11 on Linux.
#[napi]
pub fn get_cursor_position() -> Result<Option<(f64, f64)>> {
    use crate::linux::get_cursor_position as get_cursor_position_impl;
    Ok(get_cursor_position_impl().map(|(x, y)| (x as f64, y as f64)))
}

/// Whether the compositor currently gives this window keyboard focus.
///
/// This is the authoritative `wl_keyboard.enter`/`leave` state, not Electron's
/// xdg-activation-based `isFocused()`. Layer surfaces can be keyboard-focused
/// without ever receiving an xdg `activated` state.
#[napi]
pub fn is_window_keyboard_focused(window_id: String) -> bool {
    crate::linux::window_keyboard_focused(&window_id)
}

/// The `Display.id` of the output a managed window's surface entered.
///
/// Wayland does not report a window's global position, but it does report which
/// outputs its surface entered. This maps that back to the `Display.id` Electron
/// uses. `null` when the window has no surface, has not entered an output yet,
/// or the compositor is too old to expose the mapping.
#[napi]
pub fn get_window_output_display_id(window_id: String) -> Option<u32> {
    crate::linux::window_output_display_id(&window_id)
}

/// The layer-shell version advertised by a live compositor, or `null`.
///
/// `null` means no live connection advertises `zwlr_layer_shell_v1`. A version
/// of 4 or higher supports `on_demand` keyboard focus, which menus require for
/// focus-loss dismissal.
#[napi]
pub fn layer_shell_version() -> Option<u32> {
    crate::linux::layer_shell_version()
}

/// Register (or clear) the layer-shell policy for a managed window.
///
/// The policy is keyed by the id the application names the window with, so it
/// may be registered before the window — or its surface — exists. It is read
/// once, when the proxy resolves a surface's window id from the decorated
/// title: a surface that has not taken a role yet becomes a layer surface with
/// these options, and a surface that is already an ordinary toplevel can never
/// become one.
///
/// Returns whether the policy was accepted; `None` clears the policy. Refused
/// options are not stored, and the window is still created as an ordinary one.
#[napi]
pub fn set_window_layer_shell(window_id: String, options: Option<LayerShellOptions>) -> bool {
    match options {
        Some(options) => crate::linux::set_layer_policy(&window_id, &options),
        None => crate::linux::clear_layer_policy(&window_id),
    }
}

/// Resize an existing layer surface, keeping its anchors and margins.
///
/// The request is applied at the surface's next commit, because layer state is
/// double-buffered. Returns whether the window currently is a layer surface.
#[napi]
pub fn set_window_layer_shell_size(window_id: String, width: u32, height: u32) -> bool {
    crate::linux::set_layer_size(&window_id, width, height)
}

/// Re-key the native state recorded for one managed window under another.
///
/// A policy switch replaces the wrapper, and the replacement is a different
/// window with a different id. The layer-shell policy and the recorded input
/// region follow it, so nothing has to be mirrored on the application side.
#[napi]
pub fn transfer_window_state(from_id: String, to_id: String) -> bool {
    crate::linux::transfer_window_state(&from_id, &to_id)
}

/// Release the native state recorded for a window that will not return.
///
/// The layer-shell policy and the recorded input region are dropped, so a
/// discarded wrapper cannot leave them behind. Do not call this for a window
/// that merely hides and is shown again: it keeps its id and needs the record.
#[napi]
pub fn forget_window_state(window_id: String) -> bool {
    crate::linux::forget_window_state(&window_id)
}

/// Whether a layer-shell policy could be sent.
///
/// The same option validation `setWindowLayerShell` applies, without storing
/// anything: callers can report options that could never be sent, and a
/// settings UI can check a choice before anything is created.
///
/// This answers for the options only, never for the compositor: whether it
/// takes layer surfaces at all is `layerShellVersion()`, and a caller that
/// needs both asks both.
#[napi]
pub fn validate_layer_shell_options(options: LayerShellOptions) -> bool {
    crate::linux::validate_layer_window(&options)
}

/// Configure the stable session id used by `xdg-session-management`.
///
/// The application generates and persists the id, then sets it here before its
/// first managed window exists. The proxy creates the compositor-side session
/// lazily, when the first named toplevel is about to be committed, and reuses
/// it for every later window.
///
/// `supported` is reported separately by [`get_window_session_capability`]; a
/// compositor that does not advertise the protocol simply never gets the
/// requests.
#[napi]
pub fn configure_window_session(session_id: String, reason: Option<WindowSessionReason>) -> bool {
    let reason = match reason {
        Some(WindowSessionReason::Recover) => 2,
        Some(WindowSessionReason::SessionRestore) => 3,
        _ => 1,
    };
    crate::linux::configure_window_session(&session_id, reason)
}

/// Register (or clear) the stable session name of a managed window.
///
/// The name is consulted once, when the decorated title names the window's
/// toplevel. It must be unique per session; the proxy appends the managed
/// window id when a name is used again, so a re-created window can still be
/// tracked without colliding with the previous incarnation.
#[napi]
pub fn set_window_session_name(window_id: String, name: Option<String>) -> bool {
    crate::linux::set_window_session_name(&window_id, name.as_deref())
}

/// Whether `xdg-session-management` can be used for window placement.
///
/// This answers for protocol availability only. A compositor is free to
/// persist only part of a window's state, so `supported` does not guarantee
/// that a position is restored.
#[napi]
pub fn get_window_session_capability() -> WindowSessionCapability {
    let (supported, reason) = crate::linux::window_session_capability();
    WindowSessionCapability { supported, reason }
}
