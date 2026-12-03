//! X11 extension/feature registry.
//!
//! X11 has one connection and one stream; extensions are feature modules that
//! inject setup requests, harvest their replies, and observe or intercept
//! requests/events. The registry declares them once; the pipeline calls the
//! hooks.
//!
//! A new extension is a module plus one [`x11_modules!`] line. It never edits
//! [`super::pipeline`](crate::linux::x11::pipeline), the reply harvester, or
//! [`X11Conn`](crate::linux::x11::state::X11Conn) for new state.

use std::sync::OnceLock;

use super::state::X11Conn;

/// The reply code that carries a successful reply (as opposed to an error).
pub(crate) const REPLY: u8 = 1;

/// A reply or error to a request the proxy injected.
///
/// The view carries offsets into [`X11Conn::rx_buf`]; the owning module reads
/// the validated bytes directly, so the pipeline does not copy every reply.
#[allow(dead_code)] // `sequence`/`inspect_len` are part of the future reply API
pub(crate) struct ReplyView {
    pub(crate) code: u8,
    pub(crate) sequence: u16,
    pub(crate) offset: usize,
    pub(crate) inspect_len: usize,
    pub(crate) is_le: bool,
}

/// A complete server event observed by the inbound pipeline.
pub(crate) struct EventView {
    pub(crate) code: u8,
    pub(crate) sequence: u16,
    pub(crate) offset: usize,
    pub(crate) inspect_len: usize,
    pub(crate) is_le: bool,
}

pub(crate) enum EventAction {
    Forward,
    #[allow(dead_code)] // reserved for a module that needs to drop an event
    Suppress,
}

/// An X11 extension or feature module.
pub(crate) trait X11Module: Send + Sync {
    /// Stable module name; also the routing key stored with injected replies.
    fn name(&self) -> &'static str;

    /// Requests to send right after the client's setup handshake, in order.
    fn setup(&self, _conn: &mut X11Conn) -> Vec<Vec<u8>> {
        Vec::new()
    }

    /// Handle a reply to a request this module injected.
    ///
    /// The pipeline always drops injected replies; this only harvests them.
    fn on_reply(&self, _conn: &mut X11Conn, _kind: u16, _reply: &ReplyView) {}

    /// Observe a complete server event.
    fn on_event(&self, _conn: &mut X11Conn, _event: &EventView) -> EventAction {
        EventAction::Forward
    }

    fn on_connection_open(&self, _conn: &mut X11Conn) {}
    fn on_connection_close(&self, _conn: &mut X11Conn) {}
}

static MODULES: OnceLock<Vec<Box<dyn X11Module>>> = OnceLock::new();

fn modules() -> &'static [Box<dyn X11Module>] {
    MODULES.get_or_init(descriptors)
}

/// The module named `name`, if registered.
pub(crate) fn get(name: &str) -> Option<&'static dyn X11Module> {
    modules()
        .iter()
        .find(|module| module.name() == name)
        .map(|module| &**module)
}

/// Every registered module, in setup order.
pub(crate) fn all() -> &'static [Box<dyn X11Module>] {
    modules()
}

/// The setup requests contributed by every module, in order.
pub(crate) fn setup_requests(conn: &mut X11Conn) -> Vec<Vec<u8>> {
    let mut requests = Vec::new();
    for module in modules() {
        requests.extend(module.setup(conn));
    }
    requests
}

/// Route a reply to the module that injected the request.
pub(crate) fn on_reply(conn: &mut X11Conn, module: &'static str, kind: u16, reply: &ReplyView) {
    if let Some(module) = get(module) {
        module.on_reply(conn, kind, reply);
    }
}

/// Notify modules that a connection is ready.
pub(crate) fn connection_opened(conn: &mut X11Conn) {
    for module in modules() {
        module.on_connection_open(conn);
    }
}

/// Notify modules that a connection is closing.
pub(crate) fn connection_closed(conn: &mut X11Conn) {
    for module in modules() {
        module.on_connection_close(conn);
    }
}

// region: Registration macro

/// Declare and register the built-in X11 extension/feature modules.
///
/// The macro declares each module and builds the descriptor list in order;
/// setup requests are emitted in the same order.
///
/// ```ignore
/// x11_modules! {
///     ewmh => Ewmh,
///     shape => Shape,
///     xinput2 => XInput2,
/// }
/// ```
macro_rules! x11_modules {
    ($($(#[$attr:meta])* $module:ident => $ty:ident),+ $(,)?) => {
        $( $(#[$attr])* pub(crate) mod $module; )+

        fn descriptors() -> ::std::vec::Vec<::std::boxed::Box<dyn X11Module>> {
            ::std::vec![$(::std::boxed::Box::new($module::$ty)),+]
        }
    };
}

x11_modules! {
    ewmh => Ewmh,
    shape => Shape,
    xinput2 => XInput2,
    query_pointer => QueryPointer,
    pointer_gestures => PointerGestures,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_names_are_unique_and_routable() {
        let mut names: Vec<&'static str> = descriptors()
            .iter()
            .map(|module| module.name())
            .collect();
        let before = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), before);
        for module in descriptors() {
            assert_eq!(get(module.name()).map(|found| found.name()), Some(module.name()));
        }
    }

    #[test]
    fn module_state_is_per_connection() {
        let mut first = X11Conn::new();
        let mut second = X11Conn::new();
        connection_opened(&mut first);
        connection_opened(&mut second);

        ewmh::state(&mut first).net_wm_moveresize = Some(0xABCD);
        assert!(ewmh::state(&mut second).net_wm_moveresize.is_none());
        assert_eq!(ewmh::state(&mut first).net_wm_moveresize, Some(0xABCD));

    }

    #[test]
    fn setup_order_follows_the_registration_list() {
        let names: Vec<&str> = descriptors().iter().map(|module| module.name()).collect();
        assert_eq!(
            names,
            ["ewmh", "shape", "xinput2", "query_pointer", "pointer_gestures"]
        );
    }
}
// endregion
