//! `xdg-session-management` on the client's connection.
//!
//! Chromium does not speak the protocol, so the proxy speaks it for the
//! application. A managed window's stable session name is registered before its
//! window exists; when the decorated title names the toplevel, the proxy
//! creates the session (once per process) and either restores or adds that
//! toplevel. The requests are emitted immediately after `set_title` and before
//! the surface's first commit, which is the window `restore_toplevel` requires.
//!
//! A toplevel's `xdg_toplevel_session_v1` handle is destroyed together with the
//! toplevel. That releases the handle, not necessarily the name: the protocol
//! frees a name only through `xdg_session_v1.remove_toplevel`, and Mutter keeps
//! the name for the life of the session object, so a window that is hidden and
//! shown again (Chromium destroys and rebuilds its toplevel) has to have its
//! name removed before it can be restored under it again. KWin drops the name
//! with the handle, where the removal is a no-op and the stored state restores.
//!
//! The protocol objects are injected on the client's connection, so their ids
//! come from the recycled-id pool and every event the compositor sends for them
//! is suppressed by the dispatcher. A request that the compositor would answer
//! with a protocol error kills the display connection, so this module validates
//! everything it can and simply declines to associate when something is missing.
//!
//! `restore_toplevel` is only legal before the first commit of the underlying
//! `wl_surface`, and Mutter tracks that fact for the life of the surface
//! (`meta_wayland_surface_has_initial_commit`). A surface that is reused by a
//! new `xdg_toplevel` — Chromium hides and shows an on-demand window this way —
//! has already committed, so its new role is added with `add_toplevel` instead;
//! restoring it would be answered with `already_mapped` and kill the connection.

use std::{
    collections::{HashMap, HashSet},
    os::fd::RawFd,
    sync::{Mutex, MutexGuard, OnceLock},
};

use crate::linux::wayland::api::{Iface, Interface, WaylandConn, objects};

// region: Wire constants

/// The staging interface name the compositor advertises.
pub(crate) const MANAGER_INTERFACE: &str = "xdg_session_manager_v1";
pub(crate) const SESSION_INTERFACE: &str = "xdg_session_v1";
pub(crate) const TOPLEVEL_SESSION_INTERFACE: &str = "xdg_toplevel_session_v1";

/// `xdg_session_manager_v1.get_session(new_id, reason, session_id)`.
const REQ_GET_SESSION: u16 = 1;
/// `xdg_session_v1.add_toplevel(new_id, toplevel, name)`.
const REQ_ADD_TOPLEVEL: u16 = 2;
/// `xdg_session_v1.restore_toplevel(new_id, toplevel, name)`.
const REQ_RESTORE_TOPLEVEL: u16 = 3;
/// `xdg_session_v1.remove_toplevel(name)`.
const REQ_REMOVE_TOPLEVEL: u16 = 4;

pub(crate) const REASON_LAUNCH: u32 = 1;
pub(crate) const REASON_RECOVER: u32 = 2;
pub(crate) const REASON_SESSION_RESTORE: u32 = 3;

/// The maximum lengths the protocol accepts for the strings it carries.
const MAX_SESSION_ID_BYTES: usize = 1024;
const MAX_NAME_BYTES: usize = 1024;

// endregion
// region: Process-global configuration

#[derive(Clone)]
pub(crate) struct SessionConfig {
    pub(crate) session_id: String,
    pub(crate) reason: u32,
}

impl SessionConfig {
    pub(crate) fn new(session_id: String, reason: u32) -> Option<Self> {
        if !valid_string(&session_id, MAX_SESSION_ID_BYTES) {
            return None;
        }
        if ![REASON_LAUNCH, REASON_RECOVER, REASON_SESSION_RESTORE].contains(&reason) {
            return None;
        }
        Some(Self { session_id, reason })
    }
}

fn config_slot() -> &'static Mutex<Option<SessionConfig>> {
    static SLOT: OnceLock<Mutex<Option<SessionConfig>>> = OnceLock::new();
    SLOT.get_or_init(Default::default)
}

fn names() -> &'static Mutex<HashMap<String, String>> {
    static NAMES: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    NAMES.get_or_init(Default::default)
}

fn owner() -> &'static Mutex<Option<RawFd>> {
    static OWNER: OnceLock<Mutex<Option<RawFd>>> = OnceLock::new();
    OWNER.get_or_init(Default::default)
}

fn lock<T>(mutex: &'static Mutex<T>) -> MutexGuard<'static, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The configured session id and launch reason, if the application set one.
fn config() -> Option<SessionConfig> {
    lock(config_slot()).clone()
}

pub(crate) fn configure(session_id: &str, reason: u32) -> bool {
    let Some(config) = SessionConfig::new(session_id.to_string(), reason) else {
        return false;
    };
    *lock(config_slot()) = Some(config);
    true
}

pub(crate) fn is_configured() -> bool {
    lock(config_slot()).is_some()
}

/// Register (or clear) the stable session name of a managed window.
pub(crate) fn set_window_name(window_id: &str, name: Option<&str>) -> bool {
    if window_id.is_empty() {
        return false;
    }
    let mut names = lock(names());
    match name {
        Some(name) => {
            if !valid_string(name, MAX_NAME_BYTES) {
                return false;
            }
            names.insert(window_id.to_string(), name.to_string());
        }
        None => {
            names.remove(window_id);
        }
    }
    true
}

pub(crate) fn window_name(window_id: &str) -> Option<String> {
    lock(names()).get(window_id).cloned()
}

/// Re-key a window's session name when a wrapper is replaced.
pub(crate) fn transfer_window(from_id: &str, to_id: &str) -> bool {
    if from_id == to_id {
        return true;
    }
    let mut names = lock(names());
    if let Some(name) = names.remove(from_id) {
        names.insert(to_id.to_string(), name);
    }
    true
}

/// Release a window's session name.
pub(crate) fn forget_window(window_id: &str) -> bool {
    lock(names()).remove(window_id).is_some()
}

/// The first connection that associates a toplevel owns the session.
///
/// Chromium can open more than one display connection. The compositor treats
/// each as a different client, and two sessions with the same id would replace
/// each other, so only the first one is used.
fn claims_session(fd: RawFd) -> bool {
    let owner = lock(owner());
    match *owner {
        Some(current) => current == fd,
        None => true,
    }
}

fn claim_session(fd: RawFd) {
    let mut owner = lock(owner());
    if owner.is_none() {
        *owner = Some(fd);
    }
}

pub(crate) fn connection_closed(fd: RawFd) {
    let mut owner = lock(owner());
    if *owner == Some(fd) {
        *owner = None;
    }
}

fn valid_string(value: &str, max_bytes: usize) -> bool {
    !value.is_empty() && value.len() <= max_bytes && !value.contains('\0')
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    *lock(config_slot()) = None;
    lock(names()).clear();
    *lock(owner()) = None;
}

#[cfg(test)]
pub(crate) fn owns_session(fd: RawFd) -> bool {
    *lock(owner()) == Some(fd)
}

// endregion
// region: Per-connection state

/// A live toplevel and the injected `xdg_toplevel_session_v1` that owns its
/// name. The handle is destroyed with the toplevel so the name becomes free
/// for its next incarnation while the compositor keeps the stored state.
pub(crate) struct Association {
    pub(crate) name: String,
    pub(crate) toplevel_session: u32,
}

#[derive(Default)]
pub(crate) struct SessionState {
    /// The registry global `(name, version)` advertised by the compositor.
    pub(crate) manager_global: Option<(u32, u32)>,
    /// The injected manager and session object ids, once a session exists.
    pub(crate) manager_id: Option<u32>,
    pub(crate) session_id: Option<u32>,
    /// Ordinary toplevels the compositor actually created, and the surface they
    /// belong to. Reserved or converted toplevels are never entered here.
    pub(crate) real_toplevels: HashMap<u32, u32>,
    /// Live toplevels and the session handle that keeps their name.
    pub(crate) associations: HashMap<u32, Association>,
    /// Every name this session object has been told about, whether or not a
    /// toplevel still holds it.
    ///
    /// A compositor keeps a name for the life of the session object: the
    /// protocol only frees one through `remove_toplevel`, and it does not
    /// require the name to be dropped when the `xdg_toplevel_session_v1`
    /// handle that held it is destroyed. Mutter keeps it; KWin drops it. So a
    /// name that has been used once may only be handed to the compositor again
    /// after an explicit `remove_toplevel`, or the request is answered with the
    /// `name_in_use` protocol error — which kills the display connection.
    pub(crate) taken_names: HashSet<String>,
    /// How many replacements of a name that is still live have been granted.
    pub(crate) incarnations: u32,
    /// Surfaces that have seen a commit, so a late title cannot attempt a
    /// restore after mapping.
    pub(crate) committed_surfaces: HashSet<u32>,
}

pub(crate) fn state(conn: &mut WaylandConn) -> &mut SessionState {
    conn.ext_state()
}

pub(crate) fn state_ref(conn: &WaylandConn) -> Option<&SessionState> {
    conn.ext_ref::<SessionState>()
}

/// Whether a live connection advertises the protocol.
pub(crate) fn protocol_available() -> bool {
    let Some(conns) = crate::linux::wayland::state::CONNS.get() else {
        return false;
    };
    let Ok(conns) = conns.lock() else {
        return false;
    };
    conns.values().any(|conn| {
        state_ref(conn).is_some_and(|state| state.manager_global.is_some())
    })
}

/// Record the ordinary toplevel the client just created.
///
/// A surface can carry a new toplevel after an on-demand window is hidden and
/// shown again. The surface itself is not new, though: a wl_surface that has
/// already committed keeps that fact in Mutter (`committed_state.is_valid`,
/// exposed as `meta_wayland_surface_has_initial_commit`), and restoring a
/// toplevel on such a surface is answered with the fatal `already_mapped`
/// error. So the committed flag belongs to the wl_surface, not the role
/// object, and a re-created role on a reused surface must be added instead of
/// restored.
pub(crate) fn note_toplevel(conn: &mut WaylandConn, wl_surface: u32, toplevel: u32) {
    let state = state(conn);
    state.real_toplevels.insert(toplevel, wl_surface);
}

/// Record that a toplevel's surface has committed, so a later title uses
/// `add_toplevel` instead of trying to restore an already mapped surface.
///
/// A commit that happened before the role existed does not count: the protocol
/// names the first commit after the toplevel was created. The flag persists for
/// the life of the wl_surface, as it does in Mutter; only destroying the
/// surface clears it.
pub(crate) fn note_commit(conn: &mut WaylandConn, wl_surface: u32) {
    let state = state(conn);
    if state
        .real_toplevels
        .values()
        .any(|surface| *surface == wl_surface)
    {
        state.committed_surfaces.insert(wl_surface);
    }
}

pub(crate) fn forget_surface(conn: &mut WaylandConn, wl_surface: u32) {
    let state = state(conn);
    state.committed_surfaces.remove(&wl_surface);
    let toplevels: Vec<u32> = state
        .real_toplevels
        .iter()
        .filter_map(|(toplevel, surface)| (*surface == wl_surface).then_some(*toplevel))
        .collect();
    for toplevel in toplevels {
        state.real_toplevels.remove(&toplevel);
        state.associations.remove(&toplevel);
    }
}

pub(crate) fn forget_toplevel(conn: &mut WaylandConn, toplevel: u32) {
    let state = state(conn);
    state.real_toplevels.remove(&toplevel);
    state.associations.remove(&toplevel);
}

/// Stop tracking a toplevel that the client is destroying.
///
/// The returned request destroys its `xdg_toplevel_session_v1`. The compositor
/// keeps the stored state (only `remove_toplevel` deletes it), and it may keep
/// the name too — see [`SessionState::taken_names`] — so the next incarnation
/// frees the name before it re-associates it.
pub(crate) fn on_toplevel_destroyed(
    conn: &mut WaylandConn,
    toplevel: u32,
) -> Option<Vec<u8>> {
    let association = state(conn).associations.remove(&toplevel)?;
    Some(message(association.toplevel_session, 0, &[]))
}

// endregion
// region: Interface descriptors

pub(crate) struct XdgSessionManager;

impl Interface for XdgSessionManager {
    fn name(&self) -> &'static str {
        MANAGER_INTERFACE
    }

    fn tag(&self) -> Iface {
        Iface::XdgSessionManager
    }

    fn on_connection_open(&self, conn: &mut WaylandConn) {
        conn.ext_state::<SessionState>();
    }

    fn on_global(&self, conn: &mut WaylandConn, name: u32, version: u32) {
        state(conn).manager_global = Some((name, version));
    }

    fn on_global_remove(&self, conn: &mut WaylandConn, name: u32) {
        let state = state(conn);
        if state.manager_global.is_some_and(|(global, _)| global == name) {
            state.manager_global = None;
            state.manager_id = None;
            state.session_id = None;
            // A session object cannot outlive the manager that created it, so
            // the names it held are gone with it.
            state.taken_names.clear();
        }
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        let state = state(conn);
        if state.manager_id == Some(id) {
            state.manager_id = None;
            state.session_id = None;
            state.taken_names.clear();
        }
    }
}

pub(crate) struct XdgSession;

impl Interface for XdgSession {
    fn name(&self) -> &'static str {
        SESSION_INTERFACE
    }

    fn tag(&self) -> Iface {
        Iface::XdgSession
    }

    fn on_object_gone(&self, conn: &mut WaylandConn, id: u32) {
        let state = state(conn);
        if state.session_id == Some(id) {
            state.session_id = None;
            state.taken_names.clear();
        }
    }
}

pub(crate) struct XdgToplevelSession;

impl Interface for XdgToplevelSession {
    fn name(&self) -> &'static str {
        TOPLEVEL_SESSION_INTERFACE
    }

    fn tag(&self) -> Iface {
        Iface::XdgToplevelSession
    }
}

// endregion
// region: Request building

fn message(object_id: u32, opcode: u16, body: &[u8]) -> Vec<u8> {
    let size = 8 + body.len();
    let mut message = Vec::with_capacity(size);
    message.extend_from_slice(&object_id.to_ne_bytes());
    message.extend_from_slice(&(((size as u32) << 16) | opcode as u32).to_ne_bytes());
    message.extend_from_slice(body);
    message
}

/// A Wayland string: length including the NUL, bytes, NUL, zero padding.
fn push_string(body: &mut Vec<u8>, value: &str) {
    let bytes = value.as_bytes();
    let padded = (bytes.len() + 1).next_multiple_of(4);
    body.extend_from_slice(&((bytes.len() + 1) as u32).to_ne_bytes());
    body.extend_from_slice(bytes);
    body.resize(body.len() + (padded - bytes.len()), 0);
}

fn bind(registry_id: u32, global_name: u32, manager_id: u32) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&global_name.to_ne_bytes());
    push_string(&mut body, MANAGER_INTERFACE);
    // The protocol is at version 1; advertising a higher version does not give
    // this proxy more requests to send.
    body.extend_from_slice(&1u32.to_ne_bytes());
    body.extend_from_slice(&manager_id.to_ne_bytes());
    message(registry_id, 0, &body)
}

fn get_session(manager_id: u32, session_id: u32, reason: u32, name: &str) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&session_id.to_ne_bytes());
    body.extend_from_slice(&reason.to_ne_bytes());
    push_string(&mut body, name);
    message(manager_id, REQ_GET_SESSION, &body)
}

fn add_toplevel(
    session_id: u32,
    toplevel_session_id: u32,
    toplevel: u32,
    name: &str,
) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&toplevel_session_id.to_ne_bytes());
    body.extend_from_slice(&toplevel.to_ne_bytes());
    push_string(&mut body, name);
    message(session_id, REQ_ADD_TOPLEVEL, &body)
}

fn restore_toplevel(
    session_id: u32,
    toplevel_session_id: u32,
    toplevel: u32,
    name: &str,
) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&toplevel_session_id.to_ne_bytes());
    body.extend_from_slice(&toplevel.to_ne_bytes());
    push_string(&mut body, name);
    message(session_id, REQ_RESTORE_TOPLEVEL, &body)
}

/// Free a name and let the compositor drop the state stored under it.
///
/// `xdg_session_v1.remove_toplevel` is the only request that frees a name. A
/// compositor that still holds the name (Mutter keeps it after the toplevel
/// session handle is gone) answers a later `add_toplevel`/`restore_toplevel`
/// for it with `name_in_use`, a protocol error. A compositor that already
/// dropped it (KWin drops it with the handle) treats the removal as a no-op,
/// so pairing it with a re-association is safe on both.
fn remove_toplevel(session_id: u32, name: &str) -> Vec<u8> {
    let mut body = Vec::new();
    push_string(&mut body, name);
    message(session_id, REQ_REMOVE_TOPLEVEL, &body)
}

/// Take `count` compositor-confirmed ids from the recycled pool.
fn allocate_ids(conn: &mut WaylandConn, count: usize) -> Option<Vec<u32>> {
    let state = objects::object_state(conn);
    if state.stolen_ids.len() < count {
        return None;
    }
    let ids: Vec<u32> = state.stolen_ids.drain(..count).collect();
    state.injected_ids.extend(ids.iter().copied());
    Some(ids)
}

// endregion
// region: Association

/// Associate a decorated toplevel with the application's session.
///
/// Returns the requests to emit after the rewritten title (possibly empty).
/// Everything is validated before the first id is allocated, and the
/// association state is only updated after every request has been built, so a
/// missing id leaves the connection exactly as it was.
pub(crate) fn on_window_named(
    fd: RawFd,
    conn: &mut WaylandConn,
    toplevel: u32,
    window_id: &str,
) -> Vec<Vec<u8>> {
    let Some(name) = window_name(window_id) else {
        return Vec::new();
    };
    let Some(config) = config() else {
        return Vec::new();
    };
    let Some(registry_id) =
        crate::linux::wayland::interfaces::core::registry(conn).registry_id
    else {
        return Vec::new();
    };
    let Some(session) = state_ref(conn) else {
        return Vec::new();
    };
    let Some((global_name, _)) = session.manager_global else {
        return Vec::new();
    };
    let Some(wl_surface) = session.real_toplevels.get(&toplevel).copied() else {
        return Vec::new();
    };
    if session.associations.contains_key(&toplevel) {
        return Vec::new();
    }
    if !claims_session(fd) {
        return Vec::new();
    }

    let base_used = session
        .associations
        .values()
        .any(|association| association.name == name);
    let committed = session.committed_surfaces.contains(&wl_surface);
    let existing_session_id = session.session_id;
    let needs_session = existing_session_id.is_none();

    // A name that is not held by a live toplevel restores. While it is held,
    // another window must use a new name because the protocol refuses a name
    // that is already in the session.
    let (association_name, restore, incarnation) = if base_used {
        let incarnation = session.incarnations.saturating_add(1);
        (format!("{name}#{window_id}-{incarnation}"), false, Some(incarnation))
    } else {
        // `restore_toplevel` is only legal before the first commit of the
        // underlying wl_surface, and Mutter checks that flag for the surface's
        // whole life. A surface reused by a new toplevel (Chromium hides and
        // shows an on-demand window that way) has already committed, so its
        // new role can only be added.
        (name, !committed, None)
    };
    if !valid_string(&association_name, MAX_NAME_BYTES) {
        return Vec::new();
    }

    // A name the session object has already been told about is still held by
    // the compositor, even though the toplevel that used it is gone: the
    // protocol frees a name only through `remove_toplevel`. Chromium destroys
    // and recreates the `xdg_toplevel` when an on-demand window is hidden and
    // shown again, so the second association of an on-demand window would be a
    // `name_in_use` protocol error — fatal for the display connection. Free the
    // name first; a compositor that already dropped it treats the removal as a
    // no-op (and KWin keeps the stored state, so the window still restores).
    let rebind = !needs_session && session.taken_names.contains(&association_name);

    let count = if needs_session { 3 } else { 1 };
    let Some(ids) = allocate_ids(conn, count) else {
        return Vec::new();
    };
    let (manager_id, session_id, toplevel_session_id) = if needs_session {
        (Some(ids[0]), Some(ids[1]), ids[2])
    } else {
        (None, None, ids[0])
    };

    let mut out = Vec::new();
    if let (Some(manager_id), Some(session_id)) = (manager_id, session_id) {
        out.push(bind(registry_id, global_name, manager_id));
        out.push(get_session(
            manager_id,
            session_id,
            config.reason,
            &config.session_id,
        ));
    }
    let session_object = existing_session_id
        .or(session_id)
        .expect("a session object exists once its id was allocated");
    if rebind {
        out.push(remove_toplevel(session_object, &association_name));
    }
    out.push(if restore {
        restore_toplevel(
            session_object,
            toplevel_session_id,
            toplevel,
            &association_name,
        )
    } else {
        add_toplevel(
            session_object,
            toplevel_session_id,
            toplevel,
            &association_name,
        )
    });

    // Every request is built; commit the bookkeeping.
    {
        let session = state(conn);
        if let (Some(manager_id), Some(session_id)) = (manager_id, session_id) {
            session.manager_id = Some(manager_id);
            session.session_id = Some(session_id);
            // The ids name a new session object, which starts with no names.
            session.taken_names.clear();
        }
        session.taken_names.insert(association_name.clone());
        session.associations.insert(
            toplevel,
            Association {
                name: association_name,
                toplevel_session: toplevel_session_id,
            },
        );
        if let Some(incarnation) = incarnation {
            session.incarnations = incarnation;
        }
    }
    if let Some(manager_id) = manager_id {
        conn.ifaces.insert(manager_id, Iface::XdgSessionManager);
    }
    if let Some(session_id) = session_id {
        conn.ifaces.insert(session_id, Iface::XdgSession);
    }
    conn.ifaces
        .insert(toplevel_session_id, Iface::XdgToplevelSession);
    if needs_session {
        claim_session(fd);
    }
    out
}

// endregion

#[cfg(test)]
mod tests {
    use super::*;
    use crate::linux::wayland::interfaces::core;
    use crate::linux::wayland::test_support::{
        message as test_message, serial, wl_string, word,
    };

    const FD: RawFd = 94_500;
    const OTHER_FD: RawFd = 94_501;

    fn fixture() -> (MutexGuard<'static, ()>, WaylandConn) {
        let guard = serial();
        reset_for_test();
        let mut conn = WaylandConn::new();
        core::registry(&mut conn).registry_id = Some(5);
        conn.ifaces.insert(5, Iface::WlRegistry);
        state(&mut conn).manager_global = Some((70, 1));
        objects::object_state(&mut conn)
            .stolen_ids
            .extend([50, 51, 52, 53, 54]);
        note_toplevel(&mut conn, 10, 30);
        assert!(configure("session-1", REASON_LAUNCH));
        assert!(set_window_name("window-1", Some("main")));
        (guard, conn)
    }


    #[test]
    fn the_first_toplevel_binds_creates_and_restores_the_session() {
        let (_serial, mut conn) = fixture();
        let out = on_window_named(FD, &mut conn, 30, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.len(), 3);

        let mut bind_body = word(70);
        bind_body.extend_from_slice(&wl_string(MANAGER_INTERFACE));
        bind_body.extend_from_slice(&word(1));
        bind_body.extend_from_slice(&word(50));
        assert_eq!(messages[0].raw(), test_message(5, 0, &bind_body).raw());

        let mut get_body = word(51);
        get_body.extend_from_slice(&word(REASON_LAUNCH));
        get_body.extend_from_slice(&wl_string("session-1"));
        assert_eq!(messages[1].raw(), test_message(50, REQ_GET_SESSION, &get_body).raw());

        let mut restore_body = word(52);
        restore_body.extend_from_slice(&word(30));
        restore_body.extend_from_slice(&wl_string("main"));
        assert_eq!(
            messages[2].raw(),
            test_message(51, REQ_RESTORE_TOPLEVEL, &restore_body).raw()
        );

        assert_eq!(conn.ifaces.get(&50), Some(&Iface::XdgSessionManager));
        assert_eq!(conn.ifaces.get(&51), Some(&Iface::XdgSession));
        assert_eq!(conn.ifaces.get(&52), Some(&Iface::XdgToplevelSession));
        assert!(owns_session(FD), "the first connection owns the session");
    }

    #[test]
    fn a_repeat_name_is_added_under_a_unique_name() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        note_toplevel(&mut conn, 11, 31);

        let out = on_window_named(FD, &mut conn, 31, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.len(), 1, "only the toplevel session object is new");
        assert_eq!(messages[0].object_id, 51, "the existing session owns the object");
        assert_eq!(messages[0].opcode, REQ_ADD_TOPLEVEL);

        let mut add_body = word(53);
        add_body.extend_from_slice(&word(31));
        add_body.extend_from_slice(&wl_string("main#window-1-1"));
        assert_eq!(messages[0].raw(), test_message(51, REQ_ADD_TOPLEVEL, &add_body).raw());
    }

    #[test]
    fn a_committed_surface_is_added_not_restored() {
        let (_serial, mut conn) = fixture();
        note_commit(&mut conn, 10);

        let out = on_window_named(FD, &mut conn, 30, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.last().unwrap().opcode, REQ_ADD_TOPLEVEL);
    }

    #[test]
    fn a_reused_committed_surface_is_added_not_restored() {
        // A hidden-and-shown Chromium window reuses its wl_surface for a new
        // xdg_toplevel. Mutter checks whether the *surface* has ever committed
        // when `restore_toplevel` arrives, so the second incarnation cannot
        // restore even though the toplevel role is fresh: that would die with
        // `already_mapped`.
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        note_commit(&mut conn, 10);
        assert!(on_toplevel_destroyed(&mut conn, 30).is_some());

        // The new toplevel has not committed yet, but the surface already has.
        note_toplevel(&mut conn, 10, 31);
        let out = on_window_named(FD, &mut conn, 31, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.len(), 2, "the session already exists");
        assert_eq!(messages[0].opcode, REQ_REMOVE_TOPLEVEL);
        assert_eq!(messages[1].opcode, REQ_ADD_TOPLEVEL);
    }

    #[test]
    fn a_window_without_a_name_or_config_is_left_alone() {
        let (_serial, mut conn) = fixture();
        assert!(on_window_named(FD, &mut conn, 30, "unknown").is_empty());
        assert!(on_window_named(FD, &mut conn, 999, "window-1").is_empty());

        *lock(config_slot()) = None;
        assert!(on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        assert!(state_ref(&conn).unwrap().associations.is_empty());
    }

    #[test]
    fn no_recycled_ids_leaves_the_connection_untouched() {
        let (_serial, mut conn) = fixture();
        objects::object_state(&mut conn).stolen_ids.clear();

        assert!(on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        let session = state_ref(&conn).unwrap();
        assert!(session.manager_id.is_none());
        assert!(session.associations.is_empty());
        assert!(session.associations.is_empty(), "no name was granted");
        assert!(!owns_session(FD));
    }

    #[test]
    fn a_second_connection_does_not_claim_the_session() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());

        let mut other = WaylandConn::new();
        core::registry(&mut other).registry_id = Some(6);
        other.ifaces.insert(6, Iface::WlRegistry);
        state(&mut other).manager_global = Some((71, 1));
        objects::object_state(&mut other)
            .stolen_ids
            .extend([60, 61, 62]);
        note_toplevel(&mut other, 20, 40);

        assert!(on_window_named(OTHER_FD, &mut other, 40, "window-1").is_empty());
        assert!(state_ref(&other).unwrap().associations.is_empty());
        assert!(owns_session(FD));
    }

    #[test]
    fn a_closed_owner_releases_the_session_for_another_connection() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());

        connection_closed(FD);
        assert!(!owns_session(FD));

        let mut other = WaylandConn::new();
        core::registry(&mut other).registry_id = Some(6);
        other.ifaces.insert(6, Iface::WlRegistry);
        state(&mut other).manager_global = Some((71, 1));
        objects::object_state(&mut other)
            .stolen_ids
            .extend([60, 61, 62]);
        note_toplevel(&mut other, 20, 40);
        assert!(!on_window_named(OTHER_FD, &mut other, 40, "window-1").is_empty());
    }

    #[test]
    fn names_follow_a_replaced_window_and_can_be_forgotten() {
        let _serial = fixture();
        assert!(transfer_window("window-1", "window-2"));
        assert_eq!(window_name("window-1"), None);
        assert_eq!(window_name("window-2").as_deref(), Some("main"));

        assert!(forget_window("window-2"));
        assert_eq!(window_name("window-2"), None);
        assert!(!forget_window("window-2"), "forgetting twice is a no-op");
    }

    #[test]
    fn configuration_is_validated() {
        let _serial = fixture();
        assert!(is_configured());
        assert!(!configure("", REASON_LAUNCH), "an empty session id is invalid");
        assert!(!configure("x", 9), "an unknown reason is invalid");
        assert_eq!(REASON_RECOVER, 2);
        assert_eq!(REASON_SESSION_RESTORE, 3);
    }

    #[test]
    fn invalid_names_are_refused() {
        let _serial = fixture();
        assert!(!set_window_name("window-1", Some("")));
        assert!(!set_window_name("window-1", Some("bad\0name")));
        assert!(!set_window_name("", Some("main")));
        assert_eq!(window_name("window-1").as_deref(), Some("main"));
        assert!(set_window_name("window-1", None));
        assert_eq!(window_name("window-1"), None);
    }

    #[test]
    fn a_surface_commit_is_remembered_and_cleaned_up() {
        let (_serial, mut conn) = fixture();
        note_commit(&mut conn, 10);
        assert!(state_ref(&conn).unwrap().committed_surfaces.contains(&10));

        forget_surface(&mut conn, 10);
        let session = state_ref(&conn).unwrap();
        assert!(!session.committed_surfaces.contains(&10));
        assert!(!session.real_toplevels.contains_key(&30));
    }

    #[test]
    fn forgetting_a_toplevel_drops_its_association_and_name() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());

        forget_toplevel(&mut conn, 30);
        let session = state_ref(&conn).unwrap();
        assert!(!session.real_toplevels.contains_key(&30));
        assert!(!session.associations.contains_key(&30));
    }

    #[test]
    fn a_toplevel_destroy_emits_the_session_handle_destroy() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        conn.ifaces.insert(30, Iface::XdgToplevel);

        let msg = test_message(30, 0, &[]);
        let action = crate::linux::wayland::dispatch::dispatch_request(
            FD,
            &mut conn,
            &msg,
            &mut Default::default(),
        );
        let crate::linux::wayland::dispatch::Action::Replace(messages) = action else {
            panic!("the destroy is emitted with the session handle");
        };
        assert_eq!(
            messages,
            vec![msg.raw().to_vec(), test_message(52, 0, &[]).raw().to_vec()]
        );
        assert!(state_ref(&conn).unwrap().associations.is_empty());
    }

    #[test]
    fn a_destroyed_toplevel_frees_its_name_for_the_next_show() {
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());
        note_commit(&mut conn, 10);

        let destroy = on_toplevel_destroyed(&mut conn, 30).expect("the handle is destroyed");
        assert_eq!(destroy, test_message(52, 0, &[]).raw());
        assert!(state_ref(&conn).unwrap().associations.is_empty());

        // Chromium reuses the same wl_surface when the window is shown again.
        // The surface already committed, so Mutter refuses to restore the new
        // toplevel and it is added under the base name instead (the name had
        // to be removed first because Mutter kept it from the first toplevel).
        note_toplevel(&mut conn, 10, 31);
        let out = on_window_named(FD, &mut conn, 31, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.len(), 2, "the session already exists");
        assert_eq!(messages[0].opcode, REQ_REMOVE_TOPLEVEL);
        assert_eq!(messages[1].opcode, REQ_ADD_TOPLEVEL);

        let mut body = word(53);
        body.extend_from_slice(&word(31));
        body.extend_from_slice(&wl_string("main"));
        assert_eq!(
            messages[1].raw(),
            test_message(51, REQ_ADD_TOPLEVEL, &body).raw()
        );
    }

    #[test]
    fn a_name_used_before_is_removed_before_it_is_restored() {
        // This is the crash this module exists to not cause: the compositor
        // keeps a name after the toplevel that used it is gone (Mutter), so a
        // re-show of the same window must free it before restoring, or the
        // connection dies with `name_in_use`.
        let (_serial, mut conn) = fixture();
        assert!(!on_window_named(FD, &mut conn, 30, "window-1").is_empty());

        let destroy = on_toplevel_destroyed(&mut conn, 30).expect("the handle is destroyed");
        assert_eq!(destroy, test_message(52, 0, &[]).raw());
        assert!(state_ref(&conn).unwrap().taken_names.contains("main"));

        note_toplevel(&mut conn, 10, 31);
        let out = on_window_named(FD, &mut conn, 31, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].object_id, 51, "on the existing session");
        assert_eq!(
            messages[0].raw(),
            test_message(
                51,
                REQ_REMOVE_TOPLEVEL,
                &wl_string("main"),
            )
            .raw()
        );
        assert_eq!(messages[1].opcode, REQ_RESTORE_TOPLEVEL);
        assert!(state_ref(&conn).unwrap().taken_names.contains("main"));
    }

    #[test]
    fn a_fresh_name_is_not_removed_first() {
        let (_serial, mut conn) = fixture();
        let out = on_window_named(FD, &mut conn, 30, "window-1");
        let messages = crate::linux::wayland::codec::decode(&out.concat()).0;
        assert!(
            messages
                .iter()
                .all(|message| message.opcode != REQ_REMOVE_TOPLEVEL),
            "the first association of a name has nothing to free"
        );
    }

    #[test]
    fn request_encoders_match_the_protocol_layout() {
        let mut session = word(51);
        session.extend_from_slice(&word(1));
        session.extend_from_slice(&wl_string("abc"));
        assert_eq!(
            get_session(50, 51, 1, "abc"),
            test_message(50, REQ_GET_SESSION, &session).raw()
        );

        let mut toplevel = word(52);
        toplevel.extend_from_slice(&word(30));
        toplevel.extend_from_slice(&wl_string("main"));
        assert_eq!(
            restore_toplevel(51, 52, 30, "main"),
            test_message(51, REQ_RESTORE_TOPLEVEL, &toplevel).raw()
        );
        assert_eq!(
            add_toplevel(51, 52, 30, "main"),
            test_message(51, REQ_ADD_TOPLEVEL, &toplevel).raw()
        );
        assert_eq!(
            remove_toplevel(51, "main"),
            test_message(51, REQ_REMOVE_TOPLEVEL, &wl_string("main")).raw()
        );
    }

    #[test]
    fn a_string_is_length_prefixed_and_padded() {
        let mut body = Vec::new();
        push_string(&mut body, "abc");
        assert_eq!(body, [word(4), b"abc\0".to_vec()].concat());
    }

    #[test]
    fn an_interface_tag_exists_for_every_descriptor() {
        // The registry test already enforces this; keep the session tags usable
        // from the wire decoder's `Iface` enum.
        assert_eq!(
            crate::linux::wayland::interfaces::tag_for_name(MANAGER_INTERFACE),
            Some(Iface::XdgSessionManager)
        );
        assert_eq!(
            crate::linux::wayland::interfaces::tag_for_name(SESSION_INTERFACE),
            Some(Iface::XdgSession)
        );
        assert_eq!(
            crate::linux::wayland::interfaces::tag_for_name(TOPLEVEL_SESSION_INTERFACE),
            Some(Iface::XdgToplevelSession)
        );
    }

    #[test]
    fn a_protocol_global_is_tracked_and_withdrawn() {
        let (_serial, mut conn) = fixture();
        let manager = XdgSessionManager;
        Interface::on_global(&manager, &mut conn, 70, 1);
        assert_eq!(state_ref(&conn).unwrap().manager_global, Some((70, 1)));

        Interface::on_global_remove(&manager, &mut conn, 70);
        assert_eq!(state_ref(&conn).unwrap().manager_global, None);
    }
}
