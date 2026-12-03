//! Display-protocol registry.
//!
//! A display protocol owns a socket type: Wayland, X11, or a future display
//! server. The transport in [`super`] knows nothing about any of them; it asks
//! this registry which protocol owns a `connect(2)` target and then hands the
//! connection to the protocol's [`ConnectionHandler`].
//!
//! The registry is populated once, from the list in [`crate::linux`], through
//! [`register_protocols!`]. Registration order is match priority: the first
//! protocol whose `matches` returns `true` owns the connection.

use std::{ffi::c_void, os::fd::RawFd, sync::OnceLock};

use super::ConnectionHandler;

/// A display protocol the transport can proxy.
pub(crate) trait Protocol: Send + Sync {
    /// Stable name used by diagnostics and tests.
    fn name(&self) -> &'static str;

    /// Whether this protocol owns the socket at `addr`.
    fn matches(&self, addr: *const c_void, addrlen: u32) -> bool;

    /// Initialize process-global protocol state before the hooks are installed.
    ///
    /// Called once per install, in registration order.
    fn init(&self) {}

    /// Release process-global protocol state after connections are gone.
    ///
    /// Called once per uninstall, in registration order.
    fn shutdown(&self) {}

    /// Create the per-connection state for a matched connection.
    fn spawn(&self, app_fd: RawFd, real_fd: RawFd) -> Box<dyn ConnectionHandler>;
}

/// The ordered set of protocols installed for this process.
pub(crate) struct Registry {
    protocols: Vec<Box<dyn Protocol>>,
}

impl Registry {
    /// Build a registry, checking the one invariant the transport relies on:
    /// names are unique, so diagnostics and tests can identify a protocol.
    pub(crate) fn new(protocols: Vec<Box<dyn Protocol>>) -> Self {
        debug_assert!(
            protocols
                .iter()
                .enumerate()
                .all(|(index, protocol)| protocols[..index]
                    .iter()
                    .all(|earlier| earlier.name() != protocol.name())),
            "duplicate display protocol name"
        );
        Self { protocols }
    }

    /// First protocol that claims `addr`, in registration order.
    pub(crate) fn find(&self, addr: *const c_void, addrlen: u32) -> Option<&dyn Protocol> {
        self.protocols
            .iter()
            .map(|protocol| &**protocol)
            .find(|protocol| protocol.matches(addr, addrlen))
    }

    pub(crate) fn init(&self) {
        for protocol in &self.protocols {
            protocol.init();
        }
    }

    pub(crate) fn shutdown(&self) {
        for protocol in &self.protocols {
            protocol.shutdown();
        }
    }
}

/// Installed protocols.
///
/// The proxy is installed once per process by the N-API module initializer; a
/// second install is a programming error and is reported rather than silently
/// reusing the old registry.
static PROTOCOLS: OnceLock<Registry> = OnceLock::new();

/// Install `protocols`, or report that a registry is already installed.
pub(crate) fn install(protocols: Vec<Box<dyn Protocol>>) -> Option<&'static Registry> {
    if PROTOCOLS.set(Registry::new(protocols)).is_err() {
        eprintln!("[proxy] protocol registry is already installed");
        return None;
    }
    PROTOCOLS.get()
}

/// Find the installed protocol that owns `addr`.
pub(crate) fn find(addr: *const c_void, addrlen: u32) -> Option<&'static dyn Protocol> {
    PROTOCOLS.get()?.find(addr, addrlen)
}

/// Run protocol teardown after all connections were released.
pub(crate) fn shutdown() {
    if let Some(registry) = PROTOCOLS.get() {
        registry.shutdown();
    }
}

// region: Registration macro

/// Declare and register the built-in display protocols.
///
/// Invoked once from [`crate::linux`]. Each entry declares the module (so a new
/// protocol is one file plus one line) and constructs the protocol descriptor,
/// in match-priority order. `#[cfg]` and `#[path]` attributes are supported.
///
/// ```ignore
/// proxy::register_protocols! {
///     wayland => WaylandProtocol,
///     x11 => X11Protocol,
/// }
/// ```
macro_rules! register_protocols {
    ($($(#[$attr:meta])* $module:ident => $ty:ident),+ $(,)?) => {
        $( $(#[$attr])* mod $module; )+

        /// Every built-in display protocol, in match-priority order.
        pub(crate) fn builtin_protocols() -> ::std::vec::Vec<
            ::std::boxed::Box<dyn $crate::linux::proxy::Protocol>,
        > {
            ::std::vec![$(::std::boxed::Box::new($module::$ty)),+]
        }
    };
}

pub(crate) use register_protocols;

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use super::*;
    use crate::linux::proxy::api::{Cmsg, Direction, Filtered};

    struct DummyHandler;

    impl ConnectionHandler for DummyHandler {
        fn filter(
            &mut self,
            _dir: Direction,
            _chunk: &[u8],
            _cmsg: Option<Cmsg>,
        ) -> Option<Filtered> {
            unreachable!("the registry tests never proxy a chunk")
        }

        fn on_close(&mut self) {}
    }

    struct TestProtocol {
        name: &'static str,
        matches: bool,
        events: Arc<Mutex<Vec<&'static str>>>,
        spawned: Arc<AtomicUsize>,
    }

    impl Protocol for TestProtocol {
        fn name(&self) -> &'static str {
            self.name
        }

        fn matches(&self, _addr: *const c_void, _addrlen: u32) -> bool {
            self.matches
        }

        fn init(&self) {
            self.events.lock().unwrap().push(self.name);
        }

        fn shutdown(&self) {
            self.events.lock().unwrap().push(self.name);
        }

        fn spawn(&self, _app_fd: RawFd, _real_fd: RawFd) -> Box<dyn ConnectionHandler> {
            self.spawned.fetch_add(1, Ordering::Relaxed);
            Box::new(DummyHandler)
        }
    }

    fn protocol(
        name: &'static str,
        matches: bool,
        events: &Arc<Mutex<Vec<&'static str>>>,
    ) -> Box<dyn Protocol> {
        Box::new(TestProtocol {
            name,
            matches,
            events: Arc::clone(events),
            spawned: Arc::new(AtomicUsize::new(0)),
        })
    }

    #[test]
    fn the_first_matching_protocol_wins() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let registry = Registry::new(vec![
            protocol("first", true, &events),
            protocol("second", true, &events),
        ]);

        assert_eq!(
            registry
                .find(std::ptr::null(), 0)
                .map(|protocol| protocol.name()),
            Some("first")
        );
    }

    #[test]
    fn unmatched_addresses_have_no_protocol() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let registry = Registry::new(vec![protocol("never", false, &events)]);

        assert!(registry.find(std::ptr::null(), 0).is_none());
    }

    #[test]
    fn lifecycle_runs_in_registration_order() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let registry = Registry::new(vec![
            protocol("first", false, &events),
            protocol("second", false, &events),
        ]);

        registry.init();
        registry.shutdown();

        assert_eq!(
            *events.lock().unwrap(),
            ["first", "second", "first", "second"]
        );
    }
}
// endregion
