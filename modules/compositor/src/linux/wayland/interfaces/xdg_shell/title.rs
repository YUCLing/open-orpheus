//! `set_title` interception.
//!
//! The application never writes a bare title: `ManagedWindow` decorates it with
//! the managed window id encoded as zero-width characters, followed by the real
//! title. The id is the native layer's name for the window and stays attached to
//! the surface for as long as the surface lives; the real title is the only part
//! the compositor ever sees, and the only part any renderer can paint.

use std::os::fd::RawFd;

use crate::linux::wayland::codec::WlMessage;
use crate::linux::wayland::dispatch::{Action, Effects};
use crate::linux::wayland::inject;
use crate::linux::wayland::interfaces::session_management;
use crate::linux::wayland::interfaces::xdg_shell::{REQ_SET_TITLE, parse_custom_title};
use crate::linux::wayland::state::WaylandConn;

/// `xdg_toplevel.set_title(title)`, rebuilt without the id.
fn set_title(object_id: u32, title: &str) -> Vec<u8> {
    let bytes = title.as_bytes();
    // A wayland string is a length word (including the NUL), then the bytes and
    // the NUL, padded to a word boundary.
    let padded = (bytes.len() + 1).next_multiple_of(4);
    let mut body = Vec::with_capacity(4 + padded);
    body.extend_from_slice(&((bytes.len() + 1) as u32).to_ne_bytes());
    body.extend_from_slice(bytes);
    body.resize(4 + padded, 0);

    let size = 8 + body.len();
    let mut message = Vec::with_capacity(size);
    message.extend_from_slice(&object_id.to_ne_bytes());
    message.extend_from_slice(&(((size as u32) << 16) | REQ_SET_TITLE as u32).to_ne_bytes());
    message.extend_from_slice(&body);
    message
}

pub(crate) fn on_set_title(
    fd: Option<RawFd>,
    conn: &mut WaylandConn,
    msg: &WlMessage,
    _fx: &mut Effects,
) -> Action {
    let Some(title) = msg.str_text(8) else {
        return Action::Forward;
    };
    let Some((managed_id, real_title)) = parse_custom_title(title) else {
        // A title the application did not decorate (a page title that raced the
        // decoration): the id is already known for this surface, so forward it.
        return Action::Forward;
    };

    // Works for ordinary toplevels and for windows the proxy converted to layer
    // surfaces, which the client still addresses as toplevels.
    if let Some(wl_surf) = conn.toplevel_wl_surface(msg.object_id) {
        // The surface keeps the name for as long as it lives: a destroy in
        // between must not leave a window that cannot be reported by name.
        crate::linux::wayland::interfaces::core::surfaces(conn).surface_ids.insert(wl_surf, managed_id.clone());
        if let Some(fd) = fd {
            crate::linux::wayland::state::arm_window_cursor_watchers(fd, wl_surf, &managed_id);
        }
        // The id now names this surface, so the window's recorded region has to
        // reach it. It is emitted before this surface's next commit — a
        // `set_input_region` only takes effect at a commit — and re-marking it
        // is what gives a re-created surface the region again.
        inject::mark_region_pending(&managed_id);
    }

    // A decorated title is the first point where both the real toplevel and
    // the managed window id are known. The session requests go right after the
    // rewritten title, before the client's next commit (which the role
    // transaction may be holding).
    let mut replacement = vec![set_title(msg.object_id, real_title)];
    if let Some(fd) = fd {
        replacement.extend(session_management::on_window_named(
            fd,
            conn,
            msg.object_id,
            &managed_id,
        ));
    }
    Action::Replace(replacement)
}

#[cfg(test)]
mod tests {
    use crate::linux::wayland::interfaces::Iface;
    use crate::linux::wayland::interfaces::session_management;
    use crate::linux::wayland::interfaces::xdg_shell::decorate_title;
    use crate::linux::wayland::test_support::{header, message, serial, wl_string};
    use super::*;

    #[test]
    fn a_decorated_title_is_rewritten_without_the_id() {
        let message = set_title(31, "Now Playing");
        assert_eq!(header(&message), (31, REQ_SET_TITLE, 24));

        // length word, then the string and its NUL, then padding to a word.
        let len = u32::from_ne_bytes(message[8..12].try_into().unwrap());
        assert_eq!(len, "Now Playing".len() as u32 + 1);
        assert_eq!(&message[12..12 + "Now Playing".len()], b"Now Playing");
        assert_eq!(message.len() % 4, 0);
    }

    #[test]
    fn an_empty_real_title_is_still_a_valid_message() {
        let message = set_title(31, "");
        assert_eq!(header(&message), (31, REQ_SET_TITLE, 16));
        assert_eq!(&message[8..12], &1u32.to_ne_bytes());
    }

    #[test]
    fn a_title_with_multibyte_characters_keeps_the_right_length() {
        let message = set_title(31, "曲名");
        assert_eq!(header(&message), (31, REQ_SET_TITLE, 20));
        let len = u32::from_ne_bytes(message[8..12].try_into().unwrap());
        assert_eq!(len, "曲名".len() as u32 + 1);
        assert_eq!(&message[12..12 + "曲名".len()], "曲名".as_bytes());
    }

    #[test]
    fn a_decorated_title_emits_the_session_association_after_itself() {
        let _serial = serial();
        session_management::reset_for_test();
        assert!(session_management::configure("session-1", 1));
        assert!(session_management::set_window_name("4711", Some("main")));

        let mut conn = WaylandConn::new();
        crate::linux::wayland::interfaces::core::registry(&mut conn).registry_id = Some(5);
        conn.ifaces.insert(5, Iface::WlRegistry);
        session_management::state(&mut conn).manager_global = Some((70, 1));
        crate::linux::wayland::services::objects::object_state(&mut conn)
            .stolen_ids
            .extend([50, 51, 52]);
        // The toplevel the client built on surface 7.
        crate::linux::wayland::interfaces::xdg_shell::state(&mut conn)
            .xdg_to_wl
            .insert(20, 7);
        crate::linux::wayland::interfaces::xdg_shell::state(&mut conn)
            .top_to_xdg
            .insert(30, 20);
        conn.ifaces.insert(20, Iface::XdgSurface);
        conn.ifaces.insert(30, Iface::XdgToplevel);
        session_management::note_toplevel(&mut conn, 7, 30);

        let title = message(
            30,
            REQ_SET_TITLE,
            &wl_string(&decorate_title("4711", "Real Title")),
        );
        let Action::Replace(replacement) =
            on_set_title(Some(42), &mut conn, &title, &mut Effects::default())
        else {
            panic!("a decorated title is rewritten");
        };

        assert_eq!(replacement.len(), 4);
        assert_eq!(header(&replacement[0]).0, 30, "the rewritten title");
        assert_eq!(header(&replacement[1]), (5, 0, header(&replacement[1]).2));
        assert_eq!(header(&replacement[2]), (50, 1, header(&replacement[2]).2));
        assert_eq!(header(&replacement[3]), (51, 3, header(&replacement[3]).2));
        assert!(
            session_management::state(&mut conn)
                .associations
                .contains_key(&30),
            "the toplevel is associated once"
        );
    }

    #[test]
    fn a_bare_title_does_not_associate_a_window() {
        let _serial = serial();
        session_management::reset_for_test();
        let mut conn = WaylandConn::new();
        let title = message(30, REQ_SET_TITLE, &wl_string("Bare"));
        assert!(matches!(
            on_set_title(Some(42), &mut conn, &title, &mut Effects::default()),
            Action::Forward
        ));
    }

    #[test]
    fn the_decoration_round_trips_through_parse_and_rewrite() {
        let decorated = decorate_title("4711", "Real Title");
        assert_eq!(parse_custom_title(&decorated), Some(("4711".to_string(), "Real Title")));
        let rewritten = set_title(9, "Real Title");
        assert_eq!(&rewritten[12..12 + "Real Title".len()], b"Real Title");
    }
}
