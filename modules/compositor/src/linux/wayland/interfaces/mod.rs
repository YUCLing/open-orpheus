//! Wayland sub-protocol registry.
//!
//! One entry per Wayland interface the proxy understands. The wire protocol is
//! still Wayland; this layer decides which interface owns an object id and
//! which handler sees its requests and events.
//!
//! A new protocol family is a module (file or directory) plus one entry in
//! [`wayland_interfaces!`]. The macro declares the module, generates the
//! [`Iface`] enum and builds the descriptor list, so adding a protocol family
//! never edits [`super::codec`], the dispatch in [`super::handlers`], or
//! [`WaylandConn`] for interface state.

use std::os::fd::RawFd;
use std::sync::OnceLock;

use super::codec::WlMessage;
use super::state::WaylandConn;

/// What to do with a message after its handler ran.
pub(crate) enum Action {
    /// Forward the message unchanged.
    Forward,
    /// Drop the message.
    Suppress,
    /// Emit these messages in the original's place, in order.
    Replace(Vec<Vec<u8>>),
}

/// Side effects a handler wants applied *after* the connection lock is
/// released (global state updates / user callbacks).
#[derive(Default)]
pub(crate) struct Effects {
    pub(crate) button: Option<(u32, u32, u32, i32, i32)>,
    pub(crate) button_is_touch: bool,
    /// A window whose surface could not take the layer role, by custom id.
    pub(crate) layer_shell_refused: Option<String>,
    pub(crate) entered: Vec<(u32, i32, i32)>,
    pub(crate) pointer_axes: Vec<(u32, u32)>,
    pub(crate) destroyed_surfaces: Vec<u32>,
}

/// Per-message context handed to an [`Interface`] handler.
pub(crate) struct Ctx<'a> {
    pub(crate) fd: RawFd,
    pub(crate) conn: &'a mut WaylandConn,
    pub(crate) msg: &'a WlMessage,
    pub(crate) effects: &'a mut Effects,
}

/// A Wayland interface the proxy understands.
///
/// Every method has a harmless default, so a new interface only implements the
/// hooks it cares about. `name` is the wire interface string (for example
/// `"xdg_toplevel"`); `tag` is its generated [`Iface`] variant.
pub(crate) trait Interface: Send + Sync {
    fn name(&self) -> &'static str;
    fn tag(&self) -> Iface;

    /// A connection is ready; initialize this family's per-connection state.
    fn on_connection_open(&self, _conn: &mut WaylandConn) {}

    /// An object of this interface was created by `wl_registry.bind`.
    fn on_bind(&self, _conn: &mut WaylandConn, _msg: &WlMessage, _new_id: u32) {}

    /// A request on an object of this interface.
    fn on_request(&self, _ctx: &mut Ctx<'_>) -> Action {
        Action::Forward
    }

    /// An event on an object of this interface.
    fn on_event(&self, _ctx: &mut Ctx<'_>) -> Action {
        Action::Forward
    }

    /// A `wl_registry.global` naming this interface.
    fn on_global(&self, _conn: &mut WaylandConn, _name: u32, _version: u32) {}

    /// The global naming this interface was withdrawn.
    fn on_global_remove(&self, _conn: &mut WaylandConn, _name: u32) {}

    /// The object was destroyed or its id was released.
    fn on_object_gone(&self, _conn: &mut WaylandConn, _id: u32) {}
}

/// The registry of interfaces, built once from the macro list.
static INTERFACES: OnceLock<Vec<Box<dyn Interface>>> = OnceLock::new();

fn interfaces() -> &'static [Box<dyn Interface>] {
    INTERFACES.get_or_init(descriptors)
}

/// The handler for `tag`, if the interface is registered.
pub(crate) fn handler(tag: Iface) -> Option<&'static dyn Interface> {
    let list = interfaces();
    let index = tag as usize;
    let interface = list.get(index).map(|interface| &**interface);
    debug_assert!(
        interface.is_none_or(|interface| interface.tag() == tag),
        "interface descriptor order does not match Iface order"
    );
    interface
}

/// Initialize every family's per-connection state.
pub(crate) fn init_connection(conn: &mut WaylandConn) {
    for interface in interfaces() {
        interface.on_connection_open(conn);
    }
}

/// The interface whose wire name is `name`.
pub(crate) fn tag_for_name(name: &str) -> Option<Iface> {
    interfaces()
        .iter()
        .find(|interface| interface.name() == name)
        .map(|interface| interface.tag())
}

// region: Registration macro

/// Declare and register the built-in Wayland interfaces.
///
/// Each entry is a protocol family module and the interface types it owns. The
/// macro declares the module and generates the [`Iface`] enum plus
/// [`descriptors`], in the same order, so tag `n` is descriptor `n`.
///
/// ```ignore
/// wayland_interfaces! {
///     core => [WlDisplay, WlRegistry, WlSurface],
///     xdg_shell => [XdgWmBase, XdgSurface, XdgToplevel],
/// }
/// ```
macro_rules! wayland_interfaces {
    ($($(#[$attr:meta])* $module:ident => [$($ty:ident),+ $(,)?]),+ $(,)?) => {
        $( $(#[$attr])* pub(crate) mod $module; )+

        /// Every Wayland interface the proxy understands.
        ///
        /// The discriminants are contiguous and match [`descriptors`] exactly;
        /// the registry indexes the descriptor list with the tag.
        #[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
        #[repr(u16)]
        pub(crate) enum Iface {
            $($($ty),+),+
        }

        /// Every registered interface tag, in declaration order.
        #[cfg(test)]
        pub(crate) const IFACES: &[Iface] = &[$($(Iface::$ty),+),+];

        /// Every registered interface in declaration order.
        pub(crate) fn descriptors() -> ::std::vec::Vec<
            ::std::boxed::Box<dyn Interface>,
        > {
            ::std::vec![$($(::std::boxed::Box::new($module::$ty)),+),+]
        }
    };
}

wayland_interfaces! {
    core => [
        WlDisplay,
        WlRegistry,
        WlCompositor,
        WlSurface,
        WlSeat,
        WlPointer,
        WlKeyboard,
        WlTouch,
        WlOutput,
    ],
    xdg_shell => [
        XdgWmBase,
        XdgPositioner,
        XdgSurface,
        XdgToplevel,
        XdgPopupShim,
    ],
    layer_shell => [ZwlrLayerShell, ZwlrLayerSurface,],
    decoration => [ZxdgDecorationManager, ZxdgToplevelDecoration,],
    toplevel_icon => [XdgToplevelIconManager,],
    session_management => [XdgSessionManager, XdgSession, XdgToplevelSession],
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tag_maps_to_the_descriptor_that_reports_it() {
        for &tag in IFACES {
            let interface = handler(tag).expect("every descriptor has a tag");
            assert_eq!(interface.tag(), tag);
        }
    }

    #[test]
    fn every_wire_name_is_unique_and_resolves_back_to_its_tag() {
        let mut names: Vec<&'static str> = descriptors()
            .iter()
            .map(|interface| interface.name())
            .collect();
        let before = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), before);
        for interface in descriptors() {
            assert_eq!(tag_for_name(interface.name()), Some(interface.tag()));
        }
    }

    #[test]
    fn unknown_interfaces_are_not_registered() {
        assert_eq!(tag_for_name("wl_imaginary_v1"), None);
    }
}
// endregion
