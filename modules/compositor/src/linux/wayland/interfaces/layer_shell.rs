//! wlr-layer-shell interfaces.
//!
//! The proxy is the one that creates layer-shell objects; the client keeps
//! speaking xdg-shell through the role conversion service. These interface
//! objects exist so the registry can route globals and object cleanup, and so a
//! future client-visible layer-shell request has a home.



// region: Family state

use std::collections::HashMap;

use crate::linux::wayland::state::LayerWindow;

#[derive(Default)]
pub(crate) struct LayerShellState {
    pub(crate) layer_shell_global: Option<(u32, u32)>,
    pub(crate) layer_shell_id: Option<u32>,
    pub(crate) layer_windows: HashMap<u32, LayerWindow>,
    pub(crate) wl_to_layer: HashMap<u32, u32>,
    pub(crate) xdg_to_layer: HashMap<u32, u32>,
    pub(crate) layer_sizes: HashMap<u32, (u32, u32)>,
}

pub(crate) fn state(conn: &mut WaylandConn) -> &mut LayerShellState {
    conn.ext_state()
}

pub(crate) fn state_ref(conn: &WaylandConn) -> &LayerShellState {
    conn.ext_ref().expect("layer-shell state initialized")
}

// endregion

// region: Wire opcodes

pub(crate) const REQ_GET_LAYER_SURFACE: u16 = 0;

pub(crate) const REQ_LAYER_SET_SIZE: u16 = 0;
pub(crate) const REQ_LAYER_SET_ANCHOR: u16 = 1;
pub(crate) const REQ_LAYER_SET_EXCLUSIVE_ZONE: u16 = 2;
pub(crate) const REQ_LAYER_SET_MARGIN: u16 = 3;
pub(crate) const REQ_LAYER_SET_KEYBOARD_INTERACTIVITY: u16 = 4;
pub(crate) const REQ_LAYER_GET_POPUP: u16 = 5;
pub(crate) const REQ_LAYER_ACK_CONFIGURE: u16 = 6;
pub(crate) const REQ_LAYER_DESTROY: u16 = 7;

pub(crate) const EVT_LAYER_CONFIGURE: u16 = 0;
pub(crate) const EVT_LAYER_CLOSED: u16 = 1;

// endregion

use crate::linux::wayland::api::{Action, Ctx, Iface, Interface, WaylandConn};

pub(crate) struct ZwlrLayerShell;

impl Interface for ZwlrLayerShell {
    fn name(&self) -> &'static str {
        "zwlr_layer_shell_v1"
    }

    fn tag(&self) -> Iface {
        Iface::ZwlrLayerShell
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<LayerShellState>();
    }

    fn on_global(&self, conn: &mut WaylandConn, name: u32, version: u32) {
        state(conn).layer_shell_global = Some((name, version));
    }

    fn on_global_remove(&self, conn: &mut WaylandConn, name: u32) {
        if crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_global
            .is_some_and(|(global, _)| global == name)
        {
            state(conn).layer_shell_global = None;
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        if state(conn).layer_shell_id == Some(id) {
            state(conn).layer_shell_id = None;
        }
    }
}

pub(crate) struct ZwlrLayerSurface;

impl Interface for ZwlrLayerSurface {
    fn name(&self) -> &'static str {
        "zwlr_layer_surface_v1"
    }

    fn tag(&self) -> Iface {
        Iface::ZwlrLayerSurface
    }

    fn on_request(&self, _ctx: &mut Ctx<'_>) -> Action {
        Action::Forward
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        if let Some(window) = state(conn).layer_windows.remove(&id) {
            state(conn).wl_to_layer.remove(&window.wl_surface);
            state(conn).xdg_to_layer.remove(&window.xdg_surface);
        }
    }
}
