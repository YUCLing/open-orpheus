//! Core Wayland interfaces: display, registry, compositor, surface, seat,
//! pointer, keyboard, touch and output.
//!
//! This module is the seam of the migration: the handlers still live in
//! [`super::super::handlers`] and [`super::super::outputs`]; the interface
//! objects here are the registry's view of them.


// region: Wire opcodes

pub(crate) const EVT_DELETE_ID: u16 = 1;
pub(crate) const REQ_GET_REGISTRY: u16 = 1;

pub(crate) const REQ_BIND: u16 = 0;
pub(crate) const EVT_GLOBAL: u16 = 0;
pub(crate) const EVT_GLOBAL_REMOVE: u16 = 1;

pub(crate) const REQ_CREATE_SURFACE: u16 = 0;
pub(crate) const REQ_CREATE_REGION: u16 = 1;

pub(crate) const REQ_GET_POINTER: u16 = 0;
pub(crate) const REQ_GET_KEYBOARD: u16 = 1;
pub(crate) const REQ_GET_TOUCH: u16 = 2;
pub(crate) const WL_SEAT_RELEASE: u16 = 3;

pub(crate) const EVT_ENTER: u16 = 0;
pub(crate) const EVT_LEAVE: u16 = 1;
pub(crate) const EVT_MOTION: u16 = 2;
pub(crate) const EVT_BUTTON: u16 = 3;
pub(crate) const EVT_AXIS: u16 = 4;
pub(crate) const BTN_PRESSED: u32 = 1;
pub(crate) const WL_POINTER_RELEASE: u16 = 1;

pub(crate) const EVT_KEYBOARD_ENTER: u16 = 1;
pub(crate) const EVT_KEYBOARD_LEAVE: u16 = 2;

pub(crate) const EVT_TOUCH_DOWN: u16 = 0;
pub(crate) const WL_TOUCH_RELEASE: u16 = 0;

pub(crate) const REQ_COMMIT: u16 = 6;
pub(crate) const REQ_SET_INPUT_REGION: u16 = 5;
pub(crate) const EVT_SURFACE_ENTER: u16 = 0;
pub(crate) const EVT_SURFACE_LEAVE: u16 = 1;

pub(crate) const WL_OUTPUT_RELEASE: u16 = 0;
pub(crate) const EVT_OUTPUT_NAME: u16 = 4;

pub(crate) const REQ_REGION_DESTROY: u16 = 0;
pub(crate) const REQ_REGION_ADD: u16 = 1;

pub(crate) const REQ_DESTROY: u16 = 0;

// endregion


// region: Family state

use std::collections::HashMap;

use crate::linux::wayland::state::Output;

#[derive(Default)]
pub(crate) struct RegistryState {
    pub(crate) globals: HashMap<u32, (String, u32)>,
    pub(crate) registry_id: Option<u32>,
}

#[derive(Default)]
pub(crate) struct CompositorState {
    pub(crate) compositor_id: Option<u32>,
}

#[derive(Default)]
pub(crate) struct SurfaceState {
    pub(crate) surface_ids: HashMap<u32, String>,
    pub(crate) surface_outputs: HashMap<u32, Vec<u32>>,
}

#[derive(Default)]
pub(crate) struct InputState {
    pub(crate) pointer_focus: HashMap<u32, u32>,
    pub(crate) pointer_position: HashMap<u32, (i32, i32)>,
    pub(crate) pointer_seat: HashMap<u32, u32>,
    pub(crate) keyboard_focus: HashMap<u32, u32>,
    pub(crate) touch_seat: HashMap<u32, u32>,
}

#[derive(Default)]
pub(crate) struct OutputState {
    pub(crate) outputs: HashMap<u32, Output>,
}

pub(crate) fn registry(conn: &mut WaylandConn) -> &mut RegistryState {
    conn.ext_state()
}


pub(crate) fn compositor(conn: &mut WaylandConn) -> &mut CompositorState {
    conn.ext_state()
}


pub(crate) fn surfaces(conn: &mut WaylandConn) -> &mut SurfaceState {
    conn.ext_state()
}

pub(crate) fn surfaces_ref(conn: &WaylandConn) -> &SurfaceState {
    conn.ext_ref().expect("surface state initialized")
}

pub(crate) fn input(conn: &mut WaylandConn) -> &mut InputState {
    conn.ext_state()
}

pub(crate) fn input_ref(conn: &WaylandConn) -> &InputState {
    conn.ext_ref().expect("input state initialized")
}

pub(crate) fn output_state(conn: &mut WaylandConn) -> &mut OutputState {
    conn.ext_state()
}

pub(crate) fn output_state_ref(conn: &WaylandConn) -> &OutputState {
    conn.ext_ref().expect("output state initialized")
}

// endregion

pub(crate) mod pointer;
pub(crate) mod touch;

use crate::linux::wayland::api::{
    Action, Ctx, Iface, Interface, WaylandConn, inject, objects, outputs,
};
use crate::linux::wayland::api::wire::WlMessage;
use crate::linux::wayland::interfaces;

pub(crate) struct WlDisplay;

impl Interface for WlDisplay {
    fn name(&self) -> &'static str {
        "wl_display"
    }

    fn tag(&self) -> Iface {
        Iface::WlDisplay
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_GET_REGISTRY => objects::on_get_registry(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }
}

pub(crate) struct WlRegistry;

impl Interface for WlRegistry {
    fn name(&self) -> &'static str {
        "wl_registry"
    }

    fn tag(&self) -> Iface {
        Iface::WlRegistry
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<RegistryState>();
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_BIND => objects::on_bind(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            EVT_GLOBAL => on_global(ctx.conn, ctx.msg),
            EVT_GLOBAL_REMOVE => on_global_remove(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }
}

/// Track an advertised global and let the interface that owns it see it.
fn on_global(conn: &mut WaylandConn, msg: &WlMessage) -> Action {
    if let Some(name) = msg.u32_arg(8)
        && let Some((interface, after)) = msg.str_arg(12)
        && let Some(version) = msg.u32_arg(after)
    {
        registry(conn).globals.insert(name, (interface.to_string(), version));
        if let Some(tag) = interfaces::tag_for_name(interface)
            && let Some(handler) = interfaces::handler(tag)
        {
            handler.on_global(conn, name, version);
        }
    }
    Action::Forward
}

/// Forget a withdrawn global and notify the interface that owned it.
fn on_global_remove(conn: &mut WaylandConn, msg: &WlMessage) -> Action {
    if let Some(name) = msg.u32_arg(8) {
        let interface = registry(conn).globals.remove(&name).map(|(interface, _)| interface);
        if let Some(interface) = interface
            && let Some(tag) = interfaces::tag_for_name(&interface)
            && let Some(handler) = interfaces::handler(tag)
        {
            handler.on_global_remove(conn, name);
        }
    }
    Action::Forward
}

pub(crate) struct WlCompositor;

impl Interface for WlCompositor {
    fn name(&self) -> &'static str {
        "wl_compositor"
    }

    fn tag(&self) -> Iface {
        Iface::WlCompositor
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<CompositorState>();
    }

    fn on_bind(&self, conn: &mut WaylandConn, _msg: &WlMessage, new_id: u32) {
        compositor(conn).compositor_id = Some(new_id);
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_CREATE_SURFACE => objects::on_create_surface(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        if crate::linux::wayland::interfaces::core::compositor(conn).compositor_id == Some(id) {
            crate::linux::wayland::interfaces::core::compositor(conn).compositor_id = None;
        }
    }
}

pub(crate) struct WlSurface;

impl Interface for WlSurface {
    fn name(&self) -> &'static str {
        "wl_surface"
    }

    fn tag(&self) -> Iface {
        Iface::WlSurface
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<SurfaceState>();
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_COMMIT => on_commit(ctx),
            REQ_DESTROY => objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects),
            _ => Action::Forward,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        outputs::on_surface_event(ctx.conn, ctx.msg)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        if let Some(layer_id) = crate::linux::wayland::interfaces::layer_shell::state(conn).wl_to_layer.remove(&id) {
            conn.purge(layer_id);
        }
        // The role dies with the surface it was assigned to.
        crate::linux::wayland::services::role::role_state(conn).surface_roles.remove(&id);
        crate::linux::wayland::interfaces::core::surfaces(conn).surface_ids.remove(&id);
        crate::linux::wayland::interfaces::xdg_shell::state(conn).activated_surfaces.remove(&id);
        crate::linux::wayland::interfaces::core::input(conn).keyboard_focus.retain(|_, surface| *surface != id);
        crate::linux::wayland::interfaces::core::surfaces(conn).surface_outputs.remove(&id);
        crate::linux::wayland::interfaces::layer_shell::state(conn).layer_sizes.remove(&id);
        crate::linux::wayland::interfaces::session_management::forget_surface(conn, id);
        {
            let xdg = crate::linux::wayland::interfaces::xdg_shell::state(conn);
            xdg.popup_geometries
                .retain(|xdg_id, _| xdg.xdg_to_wl.get(xdg_id) != Some(&id));
        }
        crate::linux::wayland::interfaces::xdg_shell::state(conn).xdg_to_wl.retain(|_, v| *v != id);
        crate::linux::wayland::interfaces::xdg_shell::state(conn).wl_to_top.remove(&id);
        let focused_pointers: Vec<u32> = crate::linux::wayland::interfaces::core::input(conn).pointer_focus
            .iter()
            .filter_map(|(pointer, surface)| (*surface == id).then_some(*pointer))
            .collect();
        for pointer in focused_pointers {
            crate::linux::wayland::interfaces::core::input(conn).pointer_focus.remove(&pointer);
            crate::linux::wayland::interfaces::core::input(conn).pointer_position.remove(&pointer);
        }
    }
}

/// Emit a recorded input region and any runtime layer size immediately before
/// the commit that adopts them.
fn on_commit(ctx: &mut Ctx<'_>) -> Action {
    // The session association is decided at the decorated title, but a title
    // that arrives after this commit must not attempt to restore a mapped
    // surface. Recording the commit is what tells the two cases apart.
    crate::linux::wayland::interfaces::session_management::note_commit(
        ctx.conn,
        ctx.msg.object_id,
    );
    let mut requests =
        inject::layer_size_requests_for_commit(ctx.conn, ctx.msg.object_id).unwrap_or_default();
    if let Some(mut regions) = inject::region_requests_for_commit(ctx.conn, ctx.msg.object_id) {
        requests.append(&mut regions);
    }
    if requests.is_empty() {
        Action::Forward
    } else {
        requests.push(ctx.msg.raw().to_vec());
        Action::Replace(requests)
    }
}

pub(crate) struct WlSeat;

impl Interface for WlSeat {
    fn name(&self) -> &'static str {
        "wl_seat"
    }

    fn tag(&self) -> Iface {
        Iface::WlSeat
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<InputState>();
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_GET_POINTER => objects::on_get_pointer(ctx.conn, ctx.msg),
            REQ_GET_KEYBOARD => objects::on_get_keyboard(ctx.conn, ctx.msg),
            REQ_GET_TOUCH => objects::on_get_touch(ctx.conn, ctx.msg),
            WL_SEAT_RELEASE => objects::on_destroy(ctx.fd, ctx.conn, ctx.msg, ctx.effects),
            _ => Action::Forward,
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        crate::linux::wayland::interfaces::core::input(conn).pointer_seat.retain(|_, v| *v != id);
        crate::linux::wayland::interfaces::core::input(conn).touch_seat.retain(|_, v| *v != id);
    }
}

pub(crate) struct WlPointer;

impl Interface for WlPointer {
    fn name(&self) -> &'static str {
        "wl_pointer"
    }

    fn tag(&self) -> Iface {
        Iface::WlPointer
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            WL_POINTER_RELEASE => objects::on_pointer_release(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        pointer::on_pointer_event(ctx.conn, ctx.msg, ctx.effects)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        crate::linux::wayland::interfaces::core::input(conn).pointer_focus.remove(&id);
        crate::linux::wayland::interfaces::core::input(conn).pointer_position.remove(&id);
        crate::linux::wayland::interfaces::core::input(conn).pointer_seat.remove(&id);
    }
}

pub(crate) struct WlKeyboard;

impl Interface for WlKeyboard {
    fn name(&self) -> &'static str {
        "wl_keyboard"
    }

    fn tag(&self) -> Iface {
        Iface::WlKeyboard
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        objects::on_keyboard_event(ctx.conn, ctx.msg)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        crate::linux::wayland::interfaces::core::input(conn).keyboard_focus.remove(&id);
    }
}

pub(crate) struct WlTouch;

impl Interface for WlTouch {
    fn name(&self) -> &'static str {
        "wl_touch"
    }

    fn tag(&self) -> Iface {
        Iface::WlTouch
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            WL_TOUCH_RELEASE => objects::on_touch_release(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        touch::on_touch_event(ctx.conn, ctx.msg, ctx.effects)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        crate::linux::wayland::interfaces::core::input(conn).touch_seat.remove(&id);
    }
}

pub(crate) struct WlOutput;

impl Interface for WlOutput {
    fn name(&self) -> &'static str {
        "wl_output"
    }

    fn tag(&self) -> Iface {
        Iface::WlOutput
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<OutputState>();
    }

    fn on_bind(&self, conn: &mut WaylandConn, msg: &WlMessage, new_id: u32) {
        if let Some(global_name) = msg.u32_arg(8) {
            outputs::bound(conn, global_name, new_id);
        }
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            WL_OUTPUT_RELEASE => objects::on_output_release(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }

    fn on_global(&self, conn: &mut WaylandConn, name: u32, _version: u32) {
        outputs::advertised(conn, name);
    }

    fn on_global_remove(&self, conn: &mut WaylandConn, name: u32) {
        outputs::withdrawn(conn, name);
    }

    fn on_event(&self, ctx: &mut Ctx<'_>) -> Action {
        objects::on_output_event(ctx.conn, ctx.msg)
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        outputs::destroyed(conn, id);
    }
}

