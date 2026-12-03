//! Role conversion: the only code that emits the `zwlr_layer_*` role.
//!
//! This module tracks the `zwlr_layer_shell_v1` global the compositor
//! advertises, and turns a decided role into a bound shell object plus the
//! layer-surface state requests. The client's `xdg_toplevel` id is reused as
//! the layer surface id, so both sides keep the names they allocated.
//!
//! The role outlives the role object: the compositor keeps a surface's role
//! after the client destroys its toplevel, so a surface that has taken the
//! layer role is converted again whenever the client builds a new role object
//! on it — which is what hiding and showing a window does. `roles` owns the
//! decision; this module only emits it. The `shadow` module translates or
//! drops the xdg-shell traffic that follows; nothing there binds a global or
//! decides a role.

use super::super::codec::Iface;
#[cfg(test)]
use super::super::codec::WlMessage;
use super::super::layer_shell;
use super::super::outputs;
use super::super::state::{LayerWindow, SurfaceRole, WaylandConn};
#[cfg(test)]
use crate::linux::wayland::dispatch::Action;
#[cfg(test)]
use crate::linux::wayland::dispatch::Effects;

/// Track the interfaces the compositor advertises.
#[cfg(test)]
pub(crate) fn on_registry_global(conn: &mut WaylandConn, msg: &WlMessage) -> Action {
    if let Some(name) = msg.u32_arg(8)
        && let Some((interface, after)) = msg.str_arg(12)
        && let Some(version) = msg.u32_arg(after)
    {
        crate::linux::wayland::interfaces::core::registry(conn).globals.insert(name, (interface.to_string(), version));
        if interface == outputs::INTERFACE {
            outputs::advertised(conn, name);
        }
        if interface == layer_shell::INTERFACE {
            crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_global = Some((name, version));
        }
    }
    Action::Forward
}

/// Forget a global the compositor withdrew.
#[cfg(test)]
pub(crate) fn on_registry_global_remove(conn: &mut WaylandConn, msg: &WlMessage) -> Action {
    if let Some(name) = msg.u32_arg(8) {
        crate::linux::wayland::interfaces::core::registry(conn).globals.remove(&name);
        outputs::withdrawn(conn, name);
        if crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_global
            .is_some_and(|(global, _)| global == name)
        {
            crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_global = None;
        }
    }
    Action::Forward
}

/// Replace `xdg_surface.get_toplevel` with the layer-shell role.
///
/// The caller has already resolved which managed window this surface belongs
/// to, and what its options are; this only speaks the protocol. The client's
/// toplevel id is reused as the layer surface id, so both sides keep the names
/// they allocated.
///
/// Returns `None` when the conversion cannot be sent — no global, no spare
/// object id, no registry. The caller decides what that costs: an ordinary
/// toplevel for a fresh surface, or a dropped request for one that already
/// holds the layer role and can never take another.
pub(crate) fn convert_to_layer_surface(
    conn: &mut WaylandConn,
    xdg_surface_id: u32,
    surface_id: u32,
    toplevel_id: u32,
    options: layer_shell::LayerShellOptions,
) -> Option<Vec<Vec<u8>>> {
    let (global_name, version) = crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_global?;
    let registry_id = crate::linux::wayland::interfaces::core::registry(conn).registry_id?;

    let bound_now = crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_id.is_none();
    let shell_id = match crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_id {
        Some(id) => id,
        None => {
            let id = conn.alloc_injected_id()?;
            crate::linux::wayland::interfaces::layer_shell::state(conn).layer_shell_id = Some(id);
            conn.ifaces.insert(id, Iface::ZwlrLayerShell);
            id
        }
    };

    let mut messages = Vec::with_capacity(7);
    // Bind the version this proxy understands, not the server's maximum.
    let bound_version = version.min(layer_shell::SUPPORTED_VERSION);
    if bound_now {
        messages.push(layer_shell::bind(
            registry_id,
            global_name,
            bound_version,
            shell_id,
        ));
    }
    // A layer surface keeps the output it was created on. The policy names the
    // display by the `Display.id` the application already has, so resolve it to
    // the client's own `wl_output` object now. A display that is not bound is
    // not an error: the null object lets the compositor choose one, exactly as
    // it does when no output was requested.
    let output_id = options
        .output
        .and_then(|display_id| outputs::object_for(conn, display_id))
        .unwrap_or(0);
    messages.push(layer_shell::get_layer_surface(
        shell_id,
        toplevel_id,
        surface_id,
        output_id,
        options.layer,
        &options.namespace,
    ));
    messages.push(layer_shell::set_size(
        toplevel_id,
        options.width,
        options.height,
    ));
    messages.push(layer_shell::set_anchor(toplevel_id, options.anchor));
    messages.push(layer_shell::set_exclusive_zone(
        toplevel_id,
        options.exclusive_zone,
    ));
    messages.push(layer_shell::set_margin(
        toplevel_id,
        [
            options.margin_top,
            options.margin_right,
            options.margin_bottom,
            options.margin_left,
        ],
    ));
    messages.push(layer_shell::set_keyboard_interactivity(
        toplevel_id,
        options.effective_keyboard(bound_version),
    ));

    conn.ifaces.insert(toplevel_id, Iface::ZwlrLayerSurface);
    crate::linux::wayland::interfaces::layer_shell::state(conn).layer_windows.insert(
        toplevel_id,
        LayerWindow {
            wl_surface: surface_id,
            xdg_surface: xdg_surface_id,
        },
    );
    crate::linux::wayland::services::role::role_state(conn).surface_roles
        .insert(surface_id, SurfaceRole::Layer(options));
    crate::linux::wayland::interfaces::layer_shell::state(conn).wl_to_layer.insert(surface_id, toplevel_id);
    crate::linux::wayland::interfaces::layer_shell::state(conn).xdg_to_layer.insert(xdg_surface_id, toplevel_id);

    Some(messages)
}

#[cfg(test)]
mod tests {
    use super::super::super::interfaces::core::{
        EVT_GLOBAL, EVT_GLOBAL_REMOVE, REQ_BIND, WL_OUTPUT_RELEASE,
    };
    use super::super::super::interfaces::layer_shell::{
        REQ_GET_LAYER_SURFACE, REQ_LAYER_SET_ANCHOR, REQ_LAYER_SET_EXCLUSIVE_ZONE,
        REQ_LAYER_SET_KEYBOARD_INTERACTIVITY, REQ_LAYER_SET_MARGIN, REQ_LAYER_SET_SIZE,
    };
    use super::super::super::layer_shell::{LAYER_OVERLAY, LayerShellOptions};
    use super::super::super::outputs;
    use super::super::super::state::{self, SurfaceRole};
    use super::super::super::test_support::{
        Registered, connected, fixture, header, message, options, u32_at, wl_string, word,
    };
    use crate::linux::wayland::dispatch::dispatch_request;
    use super::*;

    #[test]
    fn registry_globals_are_tracked_and_layer_shell_noticed() {
        let (_guard, mut conn) = fixture();

        let mut body = word(63);
        body.extend_from_slice(&wl_string("zwlr_layer_shell_v1"));
        body.extend_from_slice(&word(5));
        let action = on_registry_global(&mut conn, &message(5, EVT_GLOBAL, &body));

        assert!(matches!(action, Action::Forward));
        assert_eq!(
            crate::linux::wayland::interfaces::core::registry(&mut conn).globals.get(&63).map(|(name, _)| name.as_str()),
            Some("zwlr_layer_shell_v1")
        );
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_shell_global, Some((63, 5)));
        assert!(crate::linux::wayland::interfaces::core::registry(&mut conn).globals.contains_key(&63));
    }

    #[test]
    fn output_globals_are_registered_by_display_id_and_withdrawn() {
        let (_guard, mut conn) = fixture();

        let mut body = word(77);
        body.extend_from_slice(&wl_string("wl_output"));
        body.extend_from_slice(&word(4));
        on_registry_global(&mut conn, &message(5, EVT_GLOBAL, &body));

        // The global name is the `Display.id` Electron reports.
        assert!(crate::linux::wayland::interfaces::core::output_state(&mut conn).outputs.contains_key(&77));
        assert_eq!(
            crate::linux::wayland::interfaces::core::registry(&mut conn).globals
                .get(&77)
                .map(|(interface, version)| (interface.as_str(), *version)),
            Some(("wl_output", 4))
        );

        // A withdrawn output cannot be placed on any more.
        on_registry_global_remove(&mut conn, &message(5, EVT_GLOBAL_REMOVE, &word(77)));
        assert!(!crate::linux::wayland::interfaces::core::output_state(&mut conn).outputs.contains_key(&77));
        assert!(!crate::linux::wayland::interfaces::core::registry(&mut conn).globals.contains_key(&77));
    }

    /// Availability is read from the live connections, so a compositor that
    /// withdraws the global is no longer reported as able to take layer
    /// surfaces — the flag this used to keep could not go back to false.
    #[test]
    fn availability_follows_the_global_and_goes_away_with_it() {
        let (_guard, _conn) = fixture();

        // A connection with no globals yet: nothing is available. The fd is
        // deliberately high so it cannot collide with a real socket descriptor
        // used by another test's connection entry.
        let registered = Registered::new(93_007, WaylandConn::new());
        assert_eq!(state::layer_shell_version(), None);

        registered.with(|conn| {
            let mut body = word(63);
            body.extend_from_slice(&wl_string("zwlr_layer_shell_v1"));
            body.extend_from_slice(&word(5));
            on_registry_global(conn, &message(5, EVT_GLOBAL, &body));
        });
        assert_eq!(state::layer_shell_version(), Some(5));

        registered.with(|conn| {
            on_registry_global_remove(conn, &message(5, EVT_GLOBAL_REMOVE, &word(63)));
        });
        assert!(
            state::layer_shell_version() != Some(5),
            "a withdrawn global is not available"
        );
    }

    #[test]
    fn a_global_that_is_not_layer_shell_is_only_recorded() {
        let (_guard, mut conn) = fixture();

        let mut body = word(64);
        body.extend_from_slice(&wl_string("wl_shm"));
        body.extend_from_slice(&word(1));
        on_registry_global(&mut conn, &message(5, EVT_GLOBAL, &body));

        assert_eq!(
            crate::linux::wayland::interfaces::core::registry(&mut conn).globals.get(&64).map(|(name, _)| name.as_str()),
            Some("wl_shm")
        );
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_shell_global, Some((63, 5)), "unchanged");
    }

    #[test]
    fn a_conversion_emits_the_layer_role_and_caches_it_for_the_surface() {
        let (_guard, mut conn) = fixture();
        let messages = convert_to_layer_surface(&mut conn, 20, 10, 30, options())
            .expect("the conversion is sendable");

        // bind, get_layer_surface, then the five state requests.
        assert_eq!(messages.len(), 7);
        assert_eq!(header(&messages[0]).0, 5, "bound on the client's registry");
        assert_eq!(header(&messages[0]).1, REQ_BIND);
        assert_eq!(header(&messages[1]).0, 50, "the stolen shell id");
        assert_eq!(header(&messages[1]).1, REQ_GET_LAYER_SURFACE);
        assert_eq!(
            header(&messages[2]),
            (30, REQ_LAYER_SET_SIZE, 16),
            "state is applied to the toplevel id"
        );
        assert_eq!(header(&messages[3]), (30, REQ_LAYER_SET_ANCHOR, 12));
        assert_eq!(header(&messages[4]), (30, REQ_LAYER_SET_EXCLUSIVE_ZONE, 12));
        assert_eq!(header(&messages[5]), (30, REQ_LAYER_SET_MARGIN, 24));
        assert_eq!(
            header(&messages[6]),
            (30, REQ_LAYER_SET_KEYBOARD_INTERACTIVITY, 12)
        );

        // get_layer_surface carries the surface, a null output and the namespace.
        assert_eq!(u32_at(&messages[1], 8), 30);
        assert_eq!(u32_at(&messages[1], 12), 10);
        assert_eq!(u32_at(&messages[1], 16), 0, "null output");
        assert_eq!(u32_at(&messages[1], 20), LAYER_OVERLAY);

        assert_eq!(conn.ifaces.get(&30), Some(&Iface::ZwlrLayerSurface));
        assert_eq!(conn.ifaces.get(&50), Some(&Iface::ZwlrLayerShell));
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_shell_id, Some(50));
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).wl_to_layer.get(&10), Some(&30));
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).xdg_to_layer.get(&20), Some(&30));
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_windows.get(&30).map(|w| w.wl_surface), Some(10));
        assert_eq!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_windows.get(&30).map(|w| w.xdg_surface), Some(20));
        // The role is cached on the surface so a later role object re-applies it.
        assert!(matches!(
            crate::linux::wayland::services::role::role_state(&mut conn).surface_roles.get(&10),
            Some(SurfaceRole::Layer(cached)) if *cached == options()
        ));
    }

    #[test]
    fn a_named_display_is_resolved_to_the_clients_output_object() {
        let (_guard, mut conn) = fixture();
        outputs::advertised(&mut conn, 77);
        outputs::bound(&mut conn, 77, 60);
        let requested = LayerShellOptions {
            output: Some(77),
            ..options()
        };

        let messages = convert_to_layer_surface(&mut conn, 20, 10, 30, requested)
            .expect("the conversion is sendable");

        assert_eq!(
            u32_at(&messages[1], 16),
            60,
            "the client's wl_output object, not the Display.id"
        );
        // The requested display stays on the cached role, so a later surface
        // applies it again.
        assert!(matches!(
            crate::linux::wayland::services::role::role_state(&mut conn).surface_roles.get(&10),
            Some(SurfaceRole::Layer(cached)) if cached.output == Some(77)
        ));
    }

    #[test]
    fn an_unknown_display_falls_back_to_the_compositors_choice() {
        let (_guard, mut conn) = fixture();
        let requested = LayerShellOptions {
            output: Some(99),
            ..options()
        };

        let messages = convert_to_layer_surface(&mut conn, 20, 10, 30, requested)
            .expect("the conversion is sendable");

        assert_eq!(u32_at(&messages[1], 16), 0, "the null output");
    }

    #[test]
    fn a_released_output_is_not_used_before_its_delete_id_arrives() {
        let (_guard, mut conn) = fixture();
        outputs::advertised(&mut conn, 77);
        outputs::bound(&mut conn, 77, 60);
        conn.ifaces.insert(60, Iface::WlOutput);

        // `release` is a destructor: the object is gone as soon as the request
        // is sent. No `delete_id` has arrived yet, and the layer surface must
        // still not name the released object.
        let action = dispatch_request(
            42,
            &mut conn,
            &message(60, WL_OUTPUT_RELEASE, &[]),
            &mut Effects::default(),
        );
        assert!(matches!(action, Action::Forward));
        assert_eq!(outputs::object_for(&conn, 77), None);

        let requested = LayerShellOptions {
            output: Some(77),
            ..options()
        };
        let messages = convert_to_layer_surface(&mut conn, 20, 10, 30, requested)
            .expect("the conversion is sendable");

        assert_eq!(
            u32_at(&messages[1], 16),
            0,
            "the released object is never named"
        );
    }

    #[test]
    fn a_second_conversion_reuses_the_bound_shell_object() {
        let (_guard, mut conn) = fixture();
        let first = convert_to_layer_surface(&mut conn, 20, 10, 30, options()).expect("bound");
        assert_eq!(header(&first[0]).1, REQ_BIND);

        conn.ifaces.insert(11, Iface::WlSurface);
        conn.ifaces.insert(21, Iface::XdgSurface);
        crate::linux::wayland::interfaces::xdg_shell::state(&mut conn).xdg_to_wl.insert(21, 11);
        let second = convert_to_layer_surface(&mut conn, 21, 11, 31, options()).expect("converted");

        // No second bind: the shell object the proxy bound is reused.
        assert_eq!(second.len(), 6);
        assert_eq!(header(&second[0]).0, 50, "the bound shell object");
        assert_eq!(header(&second[0]).1, REQ_GET_LAYER_SURFACE);
    }

    #[test]
    fn conversion_needs_a_global_a_registry_and_a_spare_id() {
        let (_guard, _conn) = fixture();
        let mut conn = connected();
        crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_shell_global = None;
        assert!(convert_to_layer_surface(&mut conn, 20, 10, 30, options()).is_none());
        assert!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_windows.is_empty());

        let mut conn = connected();
        crate::linux::wayland::interfaces::core::registry(&mut conn).registry_id = None;
        assert!(convert_to_layer_surface(&mut conn, 20, 10, 30, options()).is_none());

        let mut conn = connected();
        crate::linux::wayland::services::objects::object_state(&mut conn).stolen_ids.clear();
        assert!(convert_to_layer_surface(&mut conn, 20, 10, 30, options()).is_none());

        // Nothing was half-applied, so the surface is still undecided.
        assert!(crate::linux::wayland::services::role::role_state(&mut conn).surface_roles.is_empty());
        assert!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_windows.is_empty());
    }

    #[test]
    fn destroying_the_surface_forgets_its_layer_role() {
        let (_guard, mut conn) = fixture();
        convert_to_layer_surface(&mut conn, 20, 10, 30, options())
            .expect("the conversion is sendable");
        assert!(matches!(
            crate::linux::wayland::services::role::role_state(&mut conn).surface_roles.get(&10),
            Some(SurfaceRole::Layer(_))
        ));

        conn.purge(10);

        assert!(crate::linux::wayland::services::role::role_state(&mut conn).surface_roles.is_empty(), "a new surface starts clean");
        assert!(crate::linux::wayland::interfaces::layer_shell::state(&mut conn).layer_windows.is_empty());
    }
}
