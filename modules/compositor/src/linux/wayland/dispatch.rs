//! Wayland functionality: the interception/injection rules.
//!
//! Each rule lives in its own submodule and is a small function of
//! `(&mut WaylandConn, &WlMessage)` returning an [`Action`]. The dispatch
//! tables below are the single index of every intercept point.

use std::os::fd::RawFd;

use super::codec::WlMessage;
use super::interfaces::Iface;
use super::interfaces::core::EVT_DELETE_ID;
use super::services::{objects, role as roles, shadow};
use super::state::WaylandConn;

pub(crate) use super::interfaces::{Action, Effects};

pub(crate) fn dispatch_request(
    fd: RawFd,
    conn: &mut WaylandConn,
    msg: &WlMessage,
    fx: &mut Effects,
) -> Action {
    roles::dispatch(fd, conn, msg, fx)
}

pub(crate) fn dispatch_request_inner(
    fd: RawFd,
    conn: &mut WaylandConn,
    msg: &WlMessage,
    fx: &mut Effects,
) -> Action {
    // A converted window answers to xdg-shell opcodes but must not reach the
    // compositor as xdg-shell.
    if crate::linux::wayland::interfaces::layer_shell::state(conn).layer_windows.contains_key(&msg.object_id) {
        return shadow::on_client_toplevel_request(Some(fd), conn, msg, fx);
    }
    if crate::linux::wayland::interfaces::layer_shell::state(conn).xdg_to_layer.contains_key(&msg.object_id) {
        return shadow::on_client_xdg_surface_request(conn, msg);
    }
    // An id the compositor was never allowed to create an object for: a
    // converted window's xdg_surface, and every id of a client block that had
    // to be dropped. The client destroys the toplevel first, which is what
    // removes the mapping the branch above translates through.
    if crate::linux::wayland::services::objects::object_state(conn).reservations.contains_key(&msg.object_id) {
        return shadow::on_reserved_id_request(conn, msg);
    }
    // A decoration object the compositor has no toplevel for.
    if conn.ifaces.get(&msg.object_id) == Some(&Iface::ZxdgToplevelDecoration) {
        return shadow::on_decoration_object_request(conn, msg);
    }

    let Some(iface) = conn.ifaces.get(&msg.object_id).copied() else {
        return Action::Forward;
    };
    let Some(handler) = super::interfaces::handler(iface) else {
        return Action::Forward;
    };
    let mut ctx = super::interfaces::Ctx {
        fd,
        conn,
        msg,
        effects: fx,
    };
    handler.on_request(&mut ctx)
}

#[cfg(test)]
pub(crate) fn dispatch_event(conn: &mut WaylandConn, msg: &WlMessage, fx: &mut Effects) -> Action {
    dispatch_event_from(0, conn, msg, fx)
}

pub(crate) fn dispatch_event_from(
    fd: RawFd,
    conn: &mut WaylandConn,
    msg: &WlMessage,
    fx: &mut Effects,
) -> Action {
    if msg.object_id == 1 && msg.opcode == EVT_DELETE_ID {
        return objects::on_delete_id(conn, msg);
    }

    // Events for objects the proxy created for itself are not the client's
    // business (a reserved id answers with a callback `done`).
    if crate::linux::wayland::services::objects::object_state(conn).injected_ids.contains(&msg.object_id) {
        return Action::Suppress;
    }

    // A converted window's client-visible id is tagged as the layer surface it
    // became, so the tag lookup below cannot translate its events. The layer
    // window map is the authoritative "this toplevel is a layer surface" test.
    if crate::linux::wayland::interfaces::layer_shell::state_ref(conn)
        .layer_windows
        .contains_key(&msg.object_id)
    {
        return shadow::on_layer_event(conn, msg);
    }

    let Some(iface) = conn.ifaces.get(&msg.object_id).copied() else {
        return Action::Forward;
    };
    let Some(handler) = super::interfaces::handler(iface) else {
        return Action::Forward;
    };
    let mut ctx = super::interfaces::Ctx {
        fd,
        conn,
        msg,
        effects: fx,
    };
    handler.on_event(&mut ctx)
}

#[cfg(test)]
mod tests {
    use super::super::interfaces::core::{
        BTN_PRESSED, EVT_BUTTON, EVT_DELETE_ID, EVT_ENTER, EVT_GLOBAL, EVT_LEAVE, EVT_OUTPUT_NAME,
        EVT_TOUCH_DOWN, REQ_BIND, REQ_CREATE_SURFACE, REQ_GET_POINTER, REQ_GET_REGISTRY,
        REQ_GET_TOUCH, WL_TOUCH_RELEASE,
    };
    use super::super::interfaces::xdg_shell::{
        REQ_GET_TOPLEVEL, REQ_GET_XDG_SURFACE, REQ_SET_TITLE, decorate_title,
    };
    use super::super::state::{WaylandConn, init_state};
    use super::super::test_support::{header, message, serial, wl_string, word};
    use super::*;

    const FD: RawFd = 42;

    /// `wl_registry.bind(name, interface, version, id)`.
    fn bind_message(registry: u32, interface: &str, new_id: u32) -> WlMessage {
        let mut args = word(1);
        args.extend_from_slice(&wl_string(interface));
        args.extend_from_slice(&word(1));
        args.extend_from_slice(&word(new_id));
        message(registry, REQ_BIND, &args)
    }

    #[test]
    fn unknown_objects_and_opcodes_are_forwarded() {
        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();

        let unknown = message(99, 0, &word(1));
        assert!(matches!(
            dispatch_request(FD, &mut conn, &unknown, &mut fx),
            Action::Forward
        ));
        assert!(matches!(
            dispatch_event(&mut conn, &unknown, &mut fx),
            Action::Forward
        ));

        // The display is known, but this opcode is not intercepted.
        let unrelated = message(1, 99, &word(1));
        assert!(matches!(
            dispatch_request(FD, &mut conn, &unrelated, &mut fx),
            Action::Forward
        ));
        assert!(fx.button.is_none() && fx.entered.is_empty());
    }

    #[test]
    fn registry_binds_are_tracked() {
        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();

        // The client first turns the display into a registry object...
        dispatch_request(
            FD,
            &mut conn,
            &message(1, REQ_GET_REGISTRY, &word(9)),
            &mut fx,
        );
        assert_eq!(conn.ifaces.get(&9), Some(&Iface::WlRegistry));

        // ...and then binds interfaces on it.
        dispatch_request(FD, &mut conn, &bind_message(9, "wl_compositor", 2), &mut fx);
        assert_eq!(conn.ifaces.get(&2), Some(&Iface::WlCompositor));
        assert_eq!(crate::linux::wayland::interfaces::core::compositor(&mut conn).compositor_id, Some(2));

        dispatch_request(FD, &mut conn, &bind_message(9, "wl_seat", 3), &mut fx);
        assert_eq!(conn.ifaces.get(&3), Some(&Iface::WlSeat));

        dispatch_request(FD, &mut conn, &bind_message(9, "xdg_wm_base", 4), &mut fx);
        assert_eq!(conn.ifaces.get(&4), Some(&Iface::XdgWmBase));

        // Unknown interfaces are forwarded without being tagged.
        dispatch_request(FD, &mut conn, &bind_message(9, "wl_shm", 5), &mut fx);
        assert!(!conn.ifaces.contains_key(&5));
    }

    #[test]
    fn a_converted_windows_layer_configure_is_translated_through_dispatch() {
        use super::super::interfaces::layer_shell::{self, EVT_LAYER_CONFIGURE};
        use super::super::state::LayerWindow;

        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();
        // A converted window keeps the client's toplevel id, but the id is
        // tagged as the layer surface the compositor now knows.
        conn.ifaces.insert(30, Iface::ZwlrLayerSurface);
        layer_shell::state(&mut conn).layer_windows.insert(
            30,
            LayerWindow {
                wl_surface: 10,
                xdg_surface: 20,
            },
        );

        let mut body = word(123);
        body.extend_from_slice(&word(300));
        body.extend_from_slice(&word(200));
        let Action::Replace(messages) =
            dispatch_event(&mut conn, &message(30, EVT_LAYER_CONFIGURE, &body), &mut fx)
        else {
            panic!("the layer configure must be translated");
        };

        assert_eq!(header(&messages[0]), (30, 0, 20), "xdg_toplevel.configure");
        assert_eq!(header(&messages[1]), (20, 0, 12), "xdg_surface.configure");
    }

    #[test]
    fn an_output_bind_resolves_the_global_name_to_its_object() {
        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();
        conn.ifaces.insert(9, Iface::WlRegistry);

        // wl_registry.global(name, interface, version); the name is the
        // `Display.id` Electron reports.
        let mut global = word(77);
        global.extend_from_slice(&wl_string("wl_output"));
        global.extend_from_slice(&word(4));
        dispatch_event(&mut conn, &message(9, EVT_GLOBAL, &global), &mut fx);
        assert!(crate::linux::wayland::interfaces::core::output_state(&mut conn).outputs.contains_key(&77));

        // wl_registry.bind(name, interface, version, new_id)
        let mut bind = word(77);
        bind.extend_from_slice(&wl_string("wl_output"));
        bind.extend_from_slice(&word(4));
        bind.extend_from_slice(&word(500));
        dispatch_request(FD, &mut conn, &message(9, REQ_BIND, &bind), &mut fx);

        assert_eq!(conn.ifaces.get(&500), Some(&Iface::WlOutput));
        assert_eq!(super::super::outputs::object_for(&conn, 77), Some(500));

        // wl_output.name("DP-1") arrives on the bound object and is filed
        // against the display it was bound for.
        dispatch_event(
            &mut conn,
            &message(500, EVT_OUTPUT_NAME, &wl_string("DP-1")),
            &mut fx,
        );
        assert_eq!(crate::linux::wayland::interfaces::core::output_state(&mut conn).outputs[&77].name.as_deref(), Some("DP-1"));
    }

    #[test]
    fn device_creation_records_the_owning_seat() {
        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();
        conn.ifaces.insert(3, Iface::WlSeat);

        dispatch_request(
            FD,
            &mut conn,
            &message(3, REQ_GET_POINTER, &word(6)),
            &mut fx,
        );
        assert_eq!(conn.ifaces.get(&6), Some(&Iface::WlPointer));
        assert_eq!(crate::linux::wayland::interfaces::core::input(&mut conn).pointer_seat.get(&6), Some(&3));

        dispatch_request(FD, &mut conn, &message(3, REQ_GET_TOUCH, &word(7)), &mut fx);
        assert_eq!(conn.ifaces.get(&7), Some(&Iface::WlTouch));
        assert_eq!(crate::linux::wayland::interfaces::core::input(&mut conn).touch_seat.get(&7), Some(&3));
    }

    #[test]
    fn window_object_creation_links_the_whole_chain() {
        // A role creation only decides synchronously while no layer policy is
        // registered, so this has to be serialized with the tests that
        // register one.
        let _guard = serial();
        let mut conn = WaylandConn::new();
        let mut fx = Effects::default();
        conn.ifaces.insert(2, Iface::WlCompositor);
        conn.ifaces.insert(4, Iface::XdgWmBase);

        dispatch_request(
            FD,
            &mut conn,
            &message(2, REQ_CREATE_SURFACE, &word(10)),
            &mut fx,
        );
        assert_eq!(conn.ifaces.get(&10), Some(&Iface::WlSurface));

        // xdg_wm_base.get_xdg_surface(new_id, surface)
        let mut args = word(20);
        args.extend_from_slice(&word(10));
        dispatch_request(
            FD,
            &mut conn,
            &message(4, REQ_GET_XDG_SURFACE, &args),
            &mut fx,
        );
        assert_eq!(conn.ifaces.get(&20), Some(&Iface::XdgSurface));
        assert_eq!(crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).xdg_to_wl.get(&20), Some(&10));

        dispatch_request(
            FD,
            &mut conn,
            &message(20, REQ_GET_TOPLEVEL, &word(30)),
            &mut fx,
        );
        assert_eq!(conn.ifaces.get(&30), Some(&Iface::XdgToplevel));
        assert_eq!(crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).top_to_xdg.get(&30), Some(&20));
        assert_eq!(crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).wl_to_top.get(&10), Some(&30));
    }

    #[test]
    fn a_custom_title_is_recorded_and_stripped() {
        init_state();
        let mut conn = WaylandConn::new();
        conn.ifaces.insert(30, Iface::XdgToplevel);
        crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).top_to_xdg.insert(30, 20);
        crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).xdg_to_wl.insert(20, 10);

        let mut args = wl_string("normal title");
        args.extend_from_slice(&[0, 0, 0, 0]);
        assert!(matches!(
            dispatch_request(
                FD,
                &mut conn,
                &message(30, REQ_SET_TITLE, &args),
                &mut Effects::default()
            ),
            Action::Forward
        ));

        // A decorated title names the window and reaches the compositor as the
        // real title only.
        let secret = "window-42";
        let mut args = wl_string(&decorate_title(secret, "Real Title"));
        args.extend_from_slice(&[0, 0, 0, 0]);
        let mut fx = Effects::default();
        let action = dispatch_request(FD, &mut conn, &message(30, REQ_SET_TITLE, &args), &mut fx);

        let Action::Replace(messages) = action else {
            panic!("expected the title to be rewritten");
        };
        let rewritten = &messages[0];
        let len = u32::from_ne_bytes(rewritten[8..12].try_into().unwrap()) as usize;
        assert_eq!(
            std::str::from_utf8(&rewritten[12..12 + len - 1]).unwrap(),
            "Real Title"
        );

        // The surface keeps the name for the rest of its life; the same
        // association marks any recorded input region for the next commit.
        assert_eq!(crate::linux::wayland::interfaces::core::surfaces(&mut conn).surface_ids.get(&10).map(String::as_str), Some(secret));
    }

    #[test]
    fn pointer_events_track_focus_and_buttons() {
        let mut conn = WaylandConn::new();
        conn.ifaces.insert(6, Iface::WlPointer);
        crate::linux::wayland::interfaces::core::input(&mut conn).pointer_seat.insert(6, 3);
        let mut fx = Effects::default();

        // enter(serial, surface, x, y)
        let mut args = word(11);
        args.extend_from_slice(&word(10));
        args.extend_from_slice(&(64i32 << 8).to_ne_bytes());
        args.extend_from_slice(&(-32i32 << 8).to_ne_bytes());
        dispatch_event(&mut conn, &message(6, EVT_ENTER, &args), &mut fx);
        assert_eq!(crate::linux::wayland::interfaces::core::input(&mut conn).pointer_focus.get(&6), Some(&10));
        assert_eq!(fx.entered, vec![(10, 64, -32)]);

        // button(serial, time, button, state) with the pressed state
        let mut fx = Effects::default();
        let mut args = word(77);
        args.extend_from_slice(&word(1_000));
        args.extend_from_slice(&word(0x110));
        args.extend_from_slice(&word(BTN_PRESSED));
        dispatch_event(&mut conn, &message(6, EVT_BUTTON, &args), &mut fx);
        assert_eq!(fx.button, Some((3, 77, 10, 64, -32)));

        // A release does not start a drag.
        let mut fx = Effects::default();
        let mut args = word(78);
        args.extend_from_slice(&word(1_001));
        args.extend_from_slice(&word(0x110));
        args.extend_from_slice(&word(0));
        dispatch_event(&mut conn, &message(6, EVT_BUTTON, &args), &mut fx);
        assert_eq!(fx.button, None);

        // leave(serial, surface) clears the focus, so later presses do nothing.
        let mut args = word(79);
        args.extend_from_slice(&word(10));
        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(6, EVT_LEAVE, &args), &mut fx);
        assert!(!crate::linux::wayland::interfaces::core::input(&mut conn).pointer_focus.contains_key(&6));

        let mut fx = Effects::default();
        let mut args = word(80);
        args.extend_from_slice(&word(1_002));
        args.extend_from_slice(&word(0x110));
        args.extend_from_slice(&word(BTN_PRESSED));
        dispatch_event(&mut conn, &message(6, EVT_BUTTON, &args), &mut fx);
        assert_eq!(fx.button, None, "no surface is focused any more");
    }

    #[test]
    fn touch_downs_are_captured_for_the_owning_seat() {
        let mut conn = WaylandConn::new();
        conn.ifaces.insert(7, Iface::WlTouch);
        crate::linux::wayland::interfaces::core::input(&mut conn).touch_seat.insert(7, 3);

        // down(serial, time, surface, id, x, y)
        let mut args = word(21);
        args.extend_from_slice(&word(1_000));
        args.extend_from_slice(&word(10));
        args.extend_from_slice(&word(0));
        args.extend_from_slice(&(16i32 << 8).to_ne_bytes());
        args.extend_from_slice(&(32i32 << 8).to_ne_bytes());
        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(7, EVT_TOUCH_DOWN, &args), &mut fx);
        assert_eq!(fx.button, Some((3, 21, 10, 16, 32)));

        // Any other touch event (wl_touch.up is opcode 1) is passed through.
        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(7, 1, &args), &mut fx);
        assert_eq!(fx.button, None);

        // A truncated body yields no capture instead of panicking.
        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(7, EVT_TOUCH_DOWN, &word(21)), &mut fx);
        assert_eq!(fx.button, None);
    }

    #[test]
    fn releasing_a_device_drops_its_tracking() {
        let mut conn = WaylandConn::new();
        conn.ifaces.insert(7, Iface::WlTouch);
        crate::linux::wayland::interfaces::core::input(&mut conn).touch_seat.insert(7, 3);

        dispatch_request(
            FD,
            &mut conn,
            &message(7, WL_TOUCH_RELEASE, &[]),
            &mut Effects::default(),
        );

        assert!(!conn.ifaces.contains_key(&7));
        assert!(!crate::linux::wayland::interfaces::core::input(&mut conn).touch_seat.contains_key(&7));
    }

    #[test]
    fn destroyed_ids_are_stolen_up_to_a_limit() {
        let mut conn = WaylandConn::new();

        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(1, EVT_DELETE_ID, &word(50)), &mut fx);
        assert_eq!(crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids, vec![50]);
        assert!(conn.ifaces.contains_key(&1), "the display is never purged");

        // Fill the pool to the cap.
        for id in 0..31 {
            crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.push(id);
        }
        assert_eq!(crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.len(), 32);

        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(1, EVT_DELETE_ID, &word(60)), &mut fx);
        assert!(
            !crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.contains(&60),
            "no more stealing once the pool is full"
        );
    }

    #[test]
    fn injected_ids_are_recycled_regardless_of_the_cap() {
        let mut conn = WaylandConn::new();
        for id in 0..32 {
            crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.push(id);
        }
        crate::linux::wayland::services::objects::object_state(&mut conn).injected_ids.insert(300);
        conn.ifaces.insert(300, Iface::WlSurface);

        let mut fx = Effects::default();
        dispatch_event(&mut conn, &message(1, EVT_DELETE_ID, &word(300)), &mut fx);

        assert!(!crate::linux::wayland::services::objects::object_state(&mut conn).injected_ids.contains(&300));
        assert!(crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.contains(&300), "the id returns to the pool");
        assert!(!conn.ifaces.contains_key(&300), "and is purged");
    }
}
