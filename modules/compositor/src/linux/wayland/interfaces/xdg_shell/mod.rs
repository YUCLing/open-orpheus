//! xdg-shell interfaces.
//!
//! The role transaction itself remains a service (`services::role`): it spans
//! `xdg_wm_base`, `xdg_surface`, `xdg_toplevel`, `wl_surface` and the layer
//! conversion. The interface objects here handle the terminal requests and
//! events once the service has had its say.


// region: Wire opcodes and title decoration

pub(crate) const REQ_GET_XDG_SURFACE: u16 = 2;
pub(crate) const REQ_CREATE_POSITIONER: u16 = 1;
pub(crate) const REQ_DESTROY: u16 = 0;

pub(crate) const REQ_GET_TOPLEVEL: u16 = 1;
pub(crate) const REQ_GET_POPUP: u16 = 2;
pub(crate) const REQ_SET_WINDOW_GEOMETRY: u16 = 3;
pub(crate) const REQ_ACK_CONFIGURE: u16 = 4;

pub(crate) const REQ_SET_TITLE: u16 = 2;
pub(crate) const REQ_MOVE: u16 = 5;

pub(crate) const REQ_POSITIONER_SET_SIZE: u16 = 1;
pub(crate) const REQ_POSITIONER_SET_ANCHOR_RECT: u16 = 2;
pub(crate) const REQ_POSITIONER_SET_ANCHOR: u16 = 3;
pub(crate) const REQ_POSITIONER_SET_GRAVITY: u16 = 4;
pub(crate) const REQ_POSITIONER_SET_CONSTRAINT_ADJUSTMENT: u16 = 5;

pub(crate) const EVT_POPUP_CONFIGURE: u16 = 0;
pub(crate) const EVT_POPUP_DONE: u16 = 1;

pub(crate) const EVT_TOPLEVEL_CONFIGURE: u16 = 0;
pub(crate) const EVT_TOPLEVEL_CLOSE: u16 = 1;

// The id is written in zero-width format characters, one per bit, so the title
// Chromium paints itself is the real title: a client-side frame draws whatever
// local title it was given, and a compositor that implements xdg-decoration
// draws the rewritten one. Neither may show the id.
//
// U+200B (Zero Width Space) and U+200C (Zero Width Non-Joiner) are the two bit
// letters; U+200D (Zero Width Joiner) ends the run, so the real title can be
// anything. All three are Unicode `Cf` characters: Pango gives them no glyph
// and no advance, which is what keeps the run invisible.
pub(crate) const CUSTOM_ID_PREFIX: &str = "\u{200B}\u{200C}";
const ID_BIT_ZERO: char = '\u{200B}';
const ID_BIT_ONE: char = '\u{200C}';
const ID_END: char = '\u{200D}';

/// The most bytes of id a decoration may carry.
///
/// Ids are small (`"4711"`, `"layer-window-99"`); the cap only keeps a title
/// that merely starts like a decoration from decoding an unbounded string.
const MAX_ID_BYTES: usize = 64;

/// Decorate a title with the managed window id the native layer keys on.
///
/// The id is encoded into zero-width characters, so a renderer that draws the
/// title shows only `title`.
pub(crate) fn decorate_title(id: &str, title: &str) -> String {
    let mut out = String::with_capacity(
        CUSTOM_ID_PREFIX.len() + id.len() * 8 * ID_BIT_ZERO.len_utf8() + ID_END.len_utf8() + title.len(),
    );
    out.push_str(CUSTOM_ID_PREFIX);
    for byte in id.as_bytes() {
        for shift in (0..8).rev() {
            out.push(if (byte >> shift) & 1 == 0 { ID_BIT_ZERO } else { ID_BIT_ONE });
        }
    }
    out.push(ID_END);
    out.push_str(title);
    out
}

/// Split a decorated title into its managed window id and the real title.
///
/// A title that was not decorated by this module, or whose run is malformed,
/// is left alone: the proxy must never claim a title it cannot name.
pub(crate) fn parse_custom_title(title: &str) -> Option<(String, &str)> {
    let rest = title.strip_prefix(CUSTOM_ID_PREFIX)?;
    let end = rest.find(ID_END)?;
    let encoded = &rest[..end];
    if encoded.is_empty() {
        return None;
    }

    let mut bytes = Vec::with_capacity(encoded.len() / 8);
    let mut current = 0_u8;
    let mut filled = 0;
    for symbol in encoded.chars() {
        current = (current << 1)
            | match symbol {
                ID_BIT_ZERO => 0,
                ID_BIT_ONE => 1,
                _ => return None,
            };
        filled += 1;
        if filled == 8 {
            bytes.push(current);
            if bytes.len() > MAX_ID_BYTES {
                return None;
            }
            current = 0;
            filled = 0;
        }
    }
    // A trailing partial byte means the run was cut short.
    if filled != 0 {
        return None;
    }

    let id = String::from_utf8(bytes).ok()?;
    if id.is_empty() {
        return None;
    }
    Some((id, &rest[end + ID_END.len_utf8()..]))
}

// endregion


// region: Family state

use std::collections::{HashMap, HashSet};

use crate::linux::wayland::state::PopupGeometry;

#[derive(Default)]
pub(crate) struct XdgShellState {
    pub(crate) xdg_wm_base_id: Option<u32>,
    pub(crate) xdg_to_wl: HashMap<u32, u32>,
    pub(crate) wl_to_top: HashMap<u32, u32>,
    pub(crate) top_to_xdg: HashMap<u32, u32>,
    pub(crate) popup_geometries: HashMap<u32, PopupGeometry>,
    pub(crate) activated_surfaces: HashSet<u32>,
}

pub(crate) fn state(conn: &mut WaylandConn) -> &mut XdgShellState {
    conn.ext_state()
}

pub(crate) fn state_ref(conn: &WaylandConn) -> &XdgShellState {
    conn.ext_ref().expect("xdg-shell state initialized")
}

// endregion

pub(crate) mod title;

use crate::linux::wayland::api::{
    Action, Ctx, Iface, Interface, WaylandConn, objects, shadow,
};
use crate::linux::wayland::api::wire::WlMessage;

pub(crate) struct XdgWmBase;

impl Interface for XdgWmBase {
    fn name(&self) -> &'static str {
        "xdg_wm_base"
    }

    fn tag(&self) -> Iface {
        Iface::XdgWmBase
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<XdgShellState>();
    }

    fn on_bind(&self, conn: &mut WaylandConn, _msg: &WlMessage, new_id: u32) {
        state(conn).xdg_wm_base_id = Some(new_id);
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_GET_XDG_SURFACE => objects::on_get_xdg_surface(ctx.conn, ctx.msg),
            REQ_DESTROY => objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects),
            _ => Action::Forward,
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        if state(conn).xdg_wm_base_id == Some(id) {
            state(conn).xdg_wm_base_id = None;
        }
    }
}

pub(crate) struct XdgPositioner;

impl Interface for XdgPositioner {
    fn name(&self) -> &'static str {
        "xdg_positioner"
    }

    fn tag(&self) -> Iface {
        Iface::XdgPositioner
    }
}

pub(crate) struct XdgSurface;

impl Interface for XdgSurface {
    fn name(&self) -> &'static str {
        "xdg_surface"
    }

    fn tag(&self) -> Iface {
        Iface::XdgSurface
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_GET_TOPLEVEL => objects::on_get_toplevel(ctx.fd, ctx.conn, ctx.msg, None),
            REQ_SET_WINDOW_GEOMETRY => objects::on_popup_geometry(ctx.conn, ctx.msg),
            REQ_DESTROY => objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects),
            _ => Action::Forward,
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        state(conn).popup_geometries.remove(&id);
        if let Some(layer_id) = crate::linux::wayland::interfaces::layer_shell::state(conn).xdg_to_layer.remove(&id) {
            conn.purge(layer_id);
        }
        let owned_top = {
            let xdg = state(conn);
            xdg.top_to_xdg
                .iter()
                .find(|(_, v)| **v == id)
                .map(|(k, _)| *k)
        };
        if let Some(tid) = owned_top {
            conn.purge(tid);
        }
        state(conn).xdg_to_wl.remove(&id);
    }
}

pub(crate) struct XdgToplevel;

impl Interface for XdgToplevel {
    fn name(&self) -> &'static str {
        "xdg_toplevel"
    }

    fn tag(&self) -> Iface {
        Iface::XdgToplevel
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_SET_TITLE => title::on_set_title(Some(ctx.fd), ctx.conn, ctx.msg, ctx.effects),
            REQ_DESTROY => {
                // Release the session handle with the toplevel. That is not
                // what frees the name: the next incarnation removes it before
                // re-associating, because a compositor may keep it (Mutter
                // does) and answering a reused name with `name_in_use` would
                // take the display connection down.
                let session_destroy =
                    crate::linux::wayland::interfaces::session_management::on_toplevel_destroyed(
                        ctx.conn,
                        ctx.msg.object_id,
                    );
                let action = objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects);
                match session_destroy {
                    Some(session_destroy) => {
                        let mut messages = match action {
                            Action::Replace(messages) => messages,
                            _ => vec![ctx.msg.raw().to_vec()],
                        };
                        messages.push(session_destroy);
                        Action::Replace(messages)
                    }
                    None => action,
                }
            }
            _ => Action::Forward,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        // A converted window's toplevel is a client-visible xdg_toplevel backed
        // by a layer surface; its events are synthesised by the shadow service.
        if crate::linux::wayland::interfaces::layer_shell::state(ctx.conn).layer_windows.contains_key(&ctx.msg.object_id) {
            return shadow::on_layer_event(ctx.conn, ctx.msg);
        }
        match ctx.msg.opcode {
            EVT_TOPLEVEL_CONFIGURE => objects::on_toplevel_configure(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        let xdg_surface = {
            let xdg = state(conn);
            xdg.top_to_xdg.get(&id).copied()
        };
        if let Some(xdg_surface) = xdg_surface {
            state(conn).popup_geometries.remove(&xdg_surface);
        }
        let xdg = state(conn);
        xdg.top_to_xdg.remove(&id);
        xdg.wl_to_top.retain(|_, v| *v != id);
        crate::linux::wayland::interfaces::session_management::forget_toplevel(conn, id);
    }
}

pub(crate) struct XdgPopupShim;

impl Interface for XdgPopupShim {
    fn name(&self) -> &'static str {
        "xdg_popup"
    }

    fn tag(&self) -> Iface {
        Iface::XdgPopupShim
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_SET_TITLE => {
                let _ = title::on_set_title(Some(ctx.fd), ctx.conn, ctx.msg, ctx.effects);
                Action::Suppress
            }
            REQ_DESTROY => objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects),
            _ => Action::Suppress,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        objects::on_popup_event(ctx.conn, ctx.msg)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        let xdg_surface = {
            let xdg = state(conn);
            xdg.top_to_xdg.get(&id).copied()
        };
        if let Some(xdg_surface) = xdg_surface {
            state(conn).popup_geometries.remove(&xdg_surface);
        }
        let xdg = state(conn);
        xdg.top_to_xdg.remove(&id);
        xdg.wl_to_top.retain(|_, v| *v != id);
    }
}
