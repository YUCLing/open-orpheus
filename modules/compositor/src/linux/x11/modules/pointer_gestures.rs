//! Pointer-gesture module.
//!
//! Press/touch capture still lives in the core pipeline while the event-capture
//! seam is migrated; this module is the registry home for that state and the
//! place a future gesture feature hooks in.


// region: Gesture state

#[derive(PartialEq, Clone, Copy, Debug)]
pub(crate) enum GestureKind {
    Button,
    TouchBegin,
}

pub(crate) struct GestureState {
    pub(crate) root_x: i16,
    pub(crate) root_y: i16,
    pub(crate) button: u8,
    pub(crate) last_button_press: Option<Vec<u8>>,
    pub(crate) press_accum: Vec<u8>,
    pub(crate) press_remaining: usize,
    pub(crate) last_touch_begin: Option<Vec<u8>>,
    pub(crate) touch_accum: Vec<u8>,
    pub(crate) touch_remaining: usize,
    pub(crate) last_gesture: Option<crate::linux::x11::modules::pointer_gestures::GestureKind>,
}

impl Default for GestureState {
    fn default() -> Self {
        Self {
            root_x: 0,
            root_y: 0,
            button: 1, // Default to Left Click
            last_button_press: None,
            press_accum: Vec::new(),
            press_remaining: 0,
            last_touch_begin: None,
            touch_accum: Vec::new(),
            touch_remaining: 0,
            last_gesture: None,
        }
    }
}

pub(crate) fn state(conn: &mut X11Conn) -> &mut GestureState {
    conn.ext_state()
}

pub(crate) fn state_ref(conn: &X11Conn) -> &GestureState {
    conn.ext_ref().expect("gesture state initialized")
}

// endregion

use crate::linux::x11::api::{EventAction, EventView, X11Conn, X11Module};

pub(crate) struct PointerGestures;

impl X11Module for PointerGestures {
    fn name(&self) -> &'static str {
        "pointer_gestures"
    }

    fn on_connection_open(&self, conn: &mut X11Conn) {
        conn.ext_state::<GestureState>();
    }

    fn on_event(&self, conn: &mut X11Conn, event: &EventView) -> EventAction {
        // Touch the view so the event-capture seam is exercised; the parser
        // still performs the actual tracking until capture moves here.
        let _ = (
            event.code,
            event.sequence,
            event.offset,
            event.inspect_len,
            event.is_le,
            conn.is_le,
        );
        EventAction::Forward
    }
}

// region: Pointer/touch capture

// Button-press tracking: remember the latest press (root window, button,
// root coordinates) so a synthetic move can synthesize a matching release.

use crate::linux::x11::codec::*;
use crate::linux::x11::modules::xinput2::{XI_EV_TOUCH_BEGIN, XI_GENERIC_EVENT};

/// Tracks the latest button press. Returns `true` when the message is a press
/// (core ButtonPress or XI2 ButtonPress).
pub(crate) fn track_button(
    conn: &mut X11Conn,
    evt_code: u8,
    off: usize,
    inspect_len: usize,
) -> bool {
    if evt_code == EVENT_BUTTON_PRESS || evt_code == EVENT_BUTTON_RELEASE || evt_code == EVENT_MOTION_NOTIFY {
        conn.root_window = r32(&conn.rx_buf[off + 8..off + 12], conn.is_le);
        if evt_code == EVENT_BUTTON_PRESS {
            crate::linux::x11::modules::pointer_gestures::state(conn).button = conn.rx_buf[off + 1];
            crate::linux::x11::modules::pointer_gestures::state(conn).root_x = r16(&conn.rx_buf[off + 20..off + 22], conn.is_le) as i16;
            crate::linux::x11::modules::pointer_gestures::state(conn).root_y = r16(&conn.rx_buf[off + 22..off + 24], conn.is_le) as i16;
            return true;
        }
    } else if evt_code == 35 && inspect_len >= 40 {
        let evtype = r16(&conn.rx_buf[off + 8..off + 10], conn.is_le);
        if evtype == u16::from(EVENT_BUTTON_PRESS) || evtype == u16::from(EVENT_BUTTON_RELEASE) || evtype == u16::from(EVENT_MOTION_NOTIFY) {
            conn.root_window = r32(&conn.rx_buf[off + 20..off + 24], conn.is_le);
            if evtype == u16::from(EVENT_BUTTON_PRESS) {
                crate::linux::x11::modules::pointer_gestures::state(conn).button = r32(&conn.rx_buf[off + 16..off + 20], conn.is_le) as u8;
                let rx_fp = r32(&conn.rx_buf[off + 32..off + 36], conn.is_le) as i32;
                let ry_fp = r32(&conn.rx_buf[off + 36..off + 40], conn.is_le) as i32;
                crate::linux::x11::modules::pointer_gestures::state(conn).root_x = (rx_fp >> 16) as i16;
                crate::linux::x11::modules::pointer_gestures::state(conn).root_y = (ry_fp >> 16) as i16;
                return true;
            }
        }
    }
    false
}

/// Tracks an XI2 `XI_TouchBegin` (touch equivalent of a press). Returns `true`
/// when the message starts a touch sequence, so the caller can capture its
/// bytes for a later synthetic `XI_TouchEnd`.
pub(crate) fn track_touch_begin(
    conn: &mut X11Conn,
    evt_code: u8,
    off: usize,
    inspect_len: usize,
) -> bool {
    if evt_code == XI_GENERIC_EVENT && inspect_len >= 40 {
        let evtype = r16(&conn.rx_buf[off + 8..off + 10], conn.is_le);
        if evtype == XI_EV_TOUCH_BEGIN {
            // xXIDeviceEvent wire offsets (0-based, incl. 32-byte header):
            // detail(touch id)@16, root@20, root_x@32, root_y@36.
            conn.root_window = r32(&conn.rx_buf[off + 20..off + 24], conn.is_le);
            let rx_fp = r32(&conn.rx_buf[off + 32..off + 36], conn.is_le) as i32;
            let ry_fp = r32(&conn.rx_buf[off + 36..off + 40], conn.is_le) as i32;
            crate::linux::x11::modules::pointer_gestures::state(conn).root_x = (rx_fp >> 16) as i16;
            crate::linux::x11::modules::pointer_gestures::state(conn).root_y = (ry_fp >> 16) as i16;
            crate::linux::x11::modules::pointer_gestures::state(conn).button = 1; // Left Click for the _NET_WM_MOVERESIZE payload
            return true;
        }
    }
    false
}


#[cfg(test)]
mod tests {
    use crate::linux::x11::modules::xinput2::XI_EV_TOUCH_END;
    use super::*;

    /// A connection whose parse buffer holds `buf`.
    fn conn_parsing(le: bool, buf: Vec<u8>) -> X11Conn {
        let mut conn = X11Conn::new();
        conn.is_le = le;
        conn.rx_buf = buf;
        conn
    }

    /// A 32-byte core event with the press fields filled in.
    fn core_event(le: bool, code: u8, detail: u8, root: u32, x: i16, y: i16) -> Vec<u8> {
        let mut buf = vec![0u8; 32];
        buf[0] = code;
        buf[1] = detail;
        write_u32(&mut buf[8..12], root, le);
        write_u16(&mut buf[20..22], x as u16, le);
        write_u16(&mut buf[22..24], y as u16, le);
        buf
    }

    /// A 40-byte XI2 `GenericEvent`: `evtype`, device detail, root window and
    /// root coordinates (16.16 fixed point).
    fn xi2_event(le: bool, evtype: u16, detail: u32, root: u32, x_fp: i32, y_fp: i32) -> Vec<u8> {
        let mut buf = vec![0u8; 40];
        buf[0] = XI_GENERIC_EVENT;
        write_u16(&mut buf[8..10], evtype, le);
        write_u32(&mut buf[16..20], detail, le);
        write_u32(&mut buf[20..24], root, le);
        write_u32(&mut buf[32..36], x_fp as u32, le);
        write_u32(&mut buf[36..40], y_fp as u32, le);
        buf
    }

    #[test]
    fn a_core_button_press_is_remembered() {
        let mut conn = conn_parsing(true, core_event(true, 4, 3, 0x1234, -12, 34));

        assert!(track_button(&mut conn, 4, 0, 32));

        assert_eq!(conn.root_window, 0x1234);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).button, 3);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, -12, "root coordinates are signed");
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y, 34);
    }

    #[test]
    fn other_pointer_events_update_only_the_root_window() {
        for code in [5, 6] {
            let mut conn = conn_parsing(true, core_event(true, code, 3, 0x5678, -1, 2));
            crate::linux::x11::modules::pointer_gestures::state(&mut conn).button = 9;
            crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x = 5;
            crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y = 6;

            assert!(!track_button(&mut conn, code, 0, 32), "not a press");

            assert_eq!(conn.root_window, 0x5678);
            assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).button, 9, "the remembered press is untouched");
            assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, 5);
            assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y, 6);
        }
    }

    #[test]
    fn unrelated_events_change_nothing() {
        let mut conn = conn_parsing(true, core_event(true, 2, 0, 0xDEAD, 7, 8));
        conn.root_window = 0x1111;
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).button = 9;

        assert!(!track_button(&mut conn, 2, 0, 32));

        assert_eq!(conn.root_window, 0x1111);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).button, 9, "the remembered press is untouched");
    }

    #[test]
    fn an_xi2_press_is_remembered_in_fixed_point() {
        let mut conn = conn_parsing(true, xi2_event(true, 4, 3, 0x9999, 64 << 16, -32 << 16));

        assert!(track_button(&mut conn, XI_GENERIC_EVENT, 0, 40));

        assert_eq!(conn.root_window, 0x9999);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).button, 3);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, 64);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y, -32, "negative coordinates keep their sign");
    }

    #[test]
    fn an_xi2_event_that_is_not_a_press_is_ignored() {
        let mut conn = conn_parsing(true, xi2_event(true, 7, 0, 0x9999, 0, 0));

        assert!(!track_button(&mut conn, XI_GENERIC_EVENT, 0, 40));

        assert_eq!(conn.root_window, 0);
    }

    #[test]
    fn a_truncated_xi2_event_is_not_inspected() {
        // Only the first 32 bytes were parsed, so the XI2 fields cannot be read.
        let buf = xi2_event(true, 4, 3, 0x9999, 0, 0)[..32].to_vec();
        let mut conn = conn_parsing(true, buf);

        assert!(!track_button(&mut conn, XI_GENERIC_EVENT, 0, 32));

        assert_eq!(conn.root_window, 0);
    }

    #[test]
    fn an_xi2_touch_begin_maps_onto_a_left_click() {
        let mut conn = conn_parsing(
            true,
            xi2_event(true, XI_EV_TOUCH_BEGIN, 7, 0x2468, 100 << 16, 200 << 16),
        );

        assert!(track_touch_begin(&mut conn, XI_GENERIC_EVENT, 0, 40));

        assert_eq!(conn.root_window, 0x2468);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, 100);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y, 200);
        assert_eq!(crate::linux::x11::modules::pointer_gestures::state(&mut conn).button, 1, "synthesised press uses the left button");
    }

    #[test]
    fn touch_tracking_ignores_everything_else() {
        // A core press is not an XI2 touch...
        let mut conn = conn_parsing(true, core_event(true, 4, 1, 0x1, 0, 0));
        assert!(!track_touch_begin(&mut conn, 4, 0, 32));

        // ...nor is an XI2 press, an XI2 touch end, or a truncated generic event.
        let mut conn = conn_parsing(true, xi2_event(true, 4, 1, 0x1, 0, 0));
        assert!(!track_touch_begin(&mut conn, XI_GENERIC_EVENT, 0, 40));

        let mut conn = conn_parsing(true, xi2_event(true, XI_EV_TOUCH_END, 1, 0x1, 0, 0));
        assert!(!track_touch_begin(&mut conn, XI_GENERIC_EVENT, 0, 40));

        let buf = xi2_event(true, XI_EV_TOUCH_BEGIN, 1, 0x1, 0, 0)[..32].to_vec();
        let mut conn = conn_parsing(true, buf);
        assert!(!track_touch_begin(&mut conn, XI_GENERIC_EVENT, 0, 32));
    }

    #[test]
    fn both_reparsers_honour_a_big_endian_client() {
        let mut conn = conn_parsing(false, core_event(false, 4, 2, 0xABCD, -7, 9));
        assert!(track_button(&mut conn, 4, 0, 32));
        assert_eq!((conn.root_window, crate::linux::x11::modules::pointer_gestures::state(&mut conn).button), (0xABCD, 2));
        assert_eq!((crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y), (-7, 9));

        let mut conn = conn_parsing(
            false,
            xi2_event(false, XI_EV_TOUCH_BEGIN, 1, 0x1234, -5 << 16, 6 << 16),
        );
        assert!(track_touch_begin(&mut conn, XI_GENERIC_EVENT, 0, 40));
        assert_eq!(conn.root_window, 0x1234);
        assert_eq!((crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y), (-5, 6));
    }

    #[test]
    fn tracking_works_at_an_offset_inside_the_buffer() {
        let mut buf = vec![0xAA; 16];
        buf.extend_from_slice(&core_event(true, 4, 4, 0x77, 11, 12));
        let mut conn = conn_parsing(true, buf);

        assert!(track_button(&mut conn, 4, 16, 32));

        assert_eq!((conn.root_window, crate::linux::x11::modules::pointer_gestures::state(&mut conn).button), (0x77, 4));
        assert_eq!((crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x, crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y), (11, 12));
    }
}

