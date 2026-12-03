//! EWMH feature module: the atom probes the proxy interns after setup.
//!
//! Replies are harvested into [`X11Conn`]; the move/background injection APIs
//! now live in this module; `x11::services::inject` is the test/facade shim.


// region: EWMH state

#[derive(Default, Clone, Copy, Debug)]
pub(crate) struct NetWmAtoms {
    pub(crate) window_type: Option<u32>,
    pub(crate) window_type_desktop: Option<u32>,
    pub(crate) state: Option<u32>,
    pub(crate) state_below: Option<u32>,
}

#[derive(Default)]
pub(crate) struct EwmhState {
    pub(crate) net_wm_moveresize: Option<u32>,
    pub(crate) net_wm: NetWmAtoms,
}

pub(crate) fn state(conn: &mut X11Conn) -> &mut EwmhState {
    conn.ext_state()
}


// endregion

use crate::linux::x11::api::wire::*;
use crate::linux::x11::api::Sink;
use crate::linux::x11::modules::xinput2::{XI_ALLOW_EVENTS, XI_EV_TOUCH_END, XI_REJECT_TOUCH};
use crate::linux::x11::api::{REPLY, ReplyView, X11Conn, X11Module, request};

const KIND_MOVERESIZE: u16 = 1;
const KIND_WINDOW_TYPE: u16 = 2;
const KIND_WINDOW_TYPE_DESKTOP: u16 = 3;
const KIND_STATE: u16 = 4;
const KIND_STATE_BELOW: u16 = 5;

pub(crate) struct Ewmh;

impl X11Module for Ewmh {
    fn name(&self) -> &'static str {
        "ewmh"
    }

    fn on_connection_open(&self, conn: &mut X11Conn) {
        conn.ext_state::<EwmhState>();
    }

    fn setup(&self, conn: &mut X11Conn) -> Vec<Vec<u8>> {
        vec![
            request::intern_atom(conn, "_NET_WM_MOVERESIZE", self.name(), KIND_MOVERESIZE),
            request::intern_atom(conn, "_NET_WM_WINDOW_TYPE", self.name(), KIND_WINDOW_TYPE),
            request::intern_atom(
                conn,
                "_NET_WM_WINDOW_TYPE_DESKTOP",
                self.name(),
                KIND_WINDOW_TYPE_DESKTOP,
            ),
            request::intern_atom(conn, "_NET_WM_STATE", self.name(), KIND_STATE),
            request::intern_atom(conn, "_NET_WM_STATE_BELOW", self.name(), KIND_STATE_BELOW),
        ]
    }

    fn on_reply(&self, conn: &mut X11Conn, kind: u16, reply: &ReplyView) {
        if reply.code != REPLY {
            return;
        }
        let atom = || {
            let at = reply.offset + 8;
            r32(&conn.rx_buf[at..at + 4], reply.is_le)
        };
        match kind {
            KIND_MOVERESIZE => state(conn).net_wm_moveresize = Some(atom()),
            KIND_WINDOW_TYPE => state(conn).net_wm.window_type = Some(atom()),
            KIND_WINDOW_TYPE_DESKTOP => state(conn).net_wm.window_type_desktop = Some(atom()),
            KIND_STATE => state(conn).net_wm.state = Some(atom()),
            KIND_STATE_BELOW => state(conn).net_wm.state_below = Some(atom()),
            _ => {}
        }
    }
}

/// Drag the given X11 window by synthesizing the `_NET_WM_MOVERESIZE`
/// protocol: UngrabPointer + SendEvent(ClientMessage) + GetInputFocus.
///
/// A drag initiated from a touch sequence needs two extra steps a button
/// drag does not: reject the touch via `XIAllowTouchEvents` so the WM's
/// core-pointer grab actually follows the finger, and feed the client a
/// synthetic `XI_TouchEnd` so Chromium doesn't keep an unterminated touch.
pub(crate) fn move_window(conn: &mut X11Conn, sink: &Sink, window: u32) -> bool {
    let Some(atom) = crate::linux::x11::modules::ewmh::state(conn).net_wm_moveresize else {
        return false;
    };
    if conn.root_window == 0 {
        return false;
    }

    let is_touch = crate::linux::x11::modules::pointer_gestures::state(conn).last_gesture == Some(crate::linux::x11::modules::pointer_gestures::GestureKind::TouchBegin);
    let can_reject = is_touch && crate::linux::x11::modules::xinput2::state_ref(conn).opcode.is_some();

    // Injected requests: UngrabPointer, SendEvent, GetInputFocus, plus
    // XIAllowTouchEvents for touch-initiated drags.
    conn.begin_injected_requests(if can_reject { 4 } else { 3 }, "ewmh");

    // Synthesize the matching terminator so the client doesn't see a stuck
    // button or an unterminated touch sequence.
    let is_le = conn.is_le;
    let (touch_begin, button_press) = {
        let gestures = crate::linux::x11::modules::pointer_gestures::state_ref(conn);
        (
            gestures.last_touch_begin.clone(),
            gestures.last_button_press.clone(),
        )
    };
    if can_reject {
        if let Some(end) = touch_begin
            .as_deref()
            .and_then(|begin| build_touch_end(begin, is_le))
        {
            conn.pending_inbound.extend_from_slice(&end);
        }
    } else if let Some(release) = button_press
        .as_deref()
        .and_then(|p| build_release(p, is_le))
    {
        conn.pending_inbound.extend_from_slice(&release);
    }

    let mut payload = build_moveresize_move_payload(conn, window, atom);
    if can_reject
        && let Some(begin) = touch_begin.as_deref()
    {
        payload.extend_from_slice(&build_allow_touch_reject(conn, begin));
    }
    sink.send_to_server(&payload)
}

/// Core ButtonPress → ButtonRelease; XI2 ButtonPress → ButtonRelease.
pub(crate) fn build_release(press: &[u8], is_le: bool) -> Option<Vec<u8>> {
    let mut release = press.to_vec();
    let code = release[0] & 0x7F;
    if code == 4 {
        release[0] = (release[0] & 0x80) | 5;
    } else if code == 35 && release.len() >= 10 {
        write_u16(&mut release[8..10], 5, is_le);
    }
    Some(release)
}

/// Morph a captured `XI_TouchBegin` into a synthetic `XI_TouchEnd` by flipping
/// the evtype. The captured bytes were already sequence-rewritten into client
/// space, so the result can be queued straight into `pending_inbound`
/// (mirroring how `build_release` reuses the press bytes).
pub(crate) fn build_touch_end(begin: &[u8], is_le: bool) -> Option<Vec<u8>> {
    if begin.len() < 10 {
        return None;
    }
    let mut end = begin.to_vec();
    write_u16(&mut end[8..10], XI_EV_TOUCH_END, is_le);
    Some(end)
}

/// Build an `XIAllowTouchEvents(XIRejectTouch)` request for the captured touch
/// sequence. Rejecting hands the sequence over to core-pointer emulation so the
/// window manager's interactive-move grab actually follows the finger.
///
/// Wire format is the XI 2.2 `xXI2_2AllowEventsReq`: it is the XIAllowEvents
/// request (`ReqType = XI_ALLOW_EVENTS`) with `touchid`/`grab_window` appended.
pub(crate) fn build_allow_touch_reject(conn: &X11Conn, begin: &[u8]) -> Vec<u8> {
    let is_le = conn.is_le;

    // xXIDeviceEvent wire offsets: deviceid@10, detail(touch id)@16,
    // event window@24.
    let deviceid = r16(&begin[10..12], is_le);
    let touchid = r32(&begin[16..20], is_le);
    // XIAllowTouchEvents wants the window the touch was delivered to (the
    // xXIDeviceEvent `event` field), not the root.
    let grab_window = if begin.len() >= 28 {
        r32(&begin[24..28], is_le)
    } else {
        conn.root_window
    };

    // xXI2_2AllowEventsReq layout (24 bytes = length 6):
    //   reqType, ReqType, length, deviceid, pad, mode, time, touchid,
    //   grab_window.
    let mut p = vec![0u8; 24];
    p[0] = crate::linux::x11::modules::xinput2::state_ref(conn).opcode.unwrap_or(0);
    p[1] = XI_ALLOW_EVENTS;
    write_u16(&mut p[2..4], 6, is_le);
    write_u16(&mut p[4..6], deviceid, is_le);
    // p[6..8] pad
    write_u32(&mut p[8..12], XI_REJECT_TOUCH, is_le);
    write_u32(&mut p[12..16], 0, is_le); // time = CurrentTime (0)
    write_u32(&mut p[16..20], touchid, is_le);
    write_u32(&mut p[20..24], grab_window, is_le);
    p
}


pub(crate) fn build_moveresize_move_payload(conn: &X11Conn, window: u32, atom: u32) -> Vec<u8> {
    let is_le = conn.is_le;
    let mut p = vec![0u8; 56];

    // 1) UngrabPointer — release any active button grab before the move.
    p[0] = 27;
    write_u16(&mut p[2..4], 2, is_le); // request length: 2 words
    write_u32(&mut p[4..8], 0, is_le); // grab window = PointerWindow

    // 2) SendEvent wrapping a ClientMessage(_NET_WM_MOVERESIZE).
    p[8] = 25;
    p[9] = 0; // propagate = false
    write_u16(&mut p[10..12], 11, is_le); // request length: 11 words
    write_u32(&mut p[12..16], conn.root_window, is_le);
    write_u32(&mut p[16..20], 0x180000, is_le); // SubstructureRedirect | SubstructureNotify

    p[20] = 33; // ClientMessage
    p[21] = 32; // format = 32-bit
    write_u16(&mut p[22..24], 0, is_le); // sequence — filled in by the server
    write_u32(&mut p[24..28], window, is_le);
    write_u32(&mut p[28..32], atom, is_le); // _NET_WM_MOVERESIZE
    write_u32(&mut p[32..36], crate::linux::x11::modules::pointer_gestures::state_ref(conn).root_x as u32, is_le);
    write_u32(&mut p[36..40], crate::linux::x11::modules::pointer_gestures::state_ref(conn).root_y as u32, is_le);
    write_u32(&mut p[40..44], 8, is_le); // direction = _NET_WM_MOVERESIZE_MOVE
    write_u32(&mut p[44..48], crate::linux::x11::modules::pointer_gestures::state_ref(conn).button as u32, is_le);
    write_u32(&mut p[48..52], 1, is_le); // source = application

    // 3) GetInputFocus — force an immediate reply so the client's poll/select
    //    wakes and flushes the queued synthetic ButtonRelease; its reply is
    //    dropped via injected_seqs tracking in filter.rs.
    p[52] = OP_GET_INPUT_FOCUS;
    p[53] = 0; // pad
    write_u16(&mut p[54..56], 1, is_le); // request length: 1 word

    p
}


const XA_ATOM: u32 = 4;

/// Build a `ChangeProperty(window, property, XA_ATOM, 32, Replace, values)`
/// request (opcode 18).
///
/// The value words are written with the client's byte order: 32-bit property
/// data travels in the client's order and the server swaps it when the two
/// orders differ. Both EWMH properties this is used for are lists of atoms, so
/// the property type is always `XA_ATOM` and no extra atom lookup is needed.
pub(crate) fn build_change_property_payload(
    conn: &X11Conn,
    window: u32,
    property: u32,
    values: &[u32],
) -> Vec<u8> {
    crate::linux::x11::request::change_property(conn, window, property, XA_ATOM, values)
}

/// Put `window` in the background: `_NET_WM_WINDOW_TYPE` =
/// `_NET_WM_WINDOW_TYPE_DESKTOP`, then `_NET_WM_STATE` =
/// `_NET_WM_STATE_BELOW`.
///
/// The state is written on its own, without `_NET_WM_STATE_STICKY`: a window
/// manager rewrites this property wholesale, and the shape that was observed to
/// survive on KWin is a single `_NET_WM_STATE_BELOW`.
///
/// `_NET_WM_STATE_ABOVE` is the layer above *normal* windows and contradicts
/// `BELOW`, so it is never set.
///
/// Returns `false`, sending nothing, until every atom has been interned (and
/// therefore until the connection setup probes have been answered).
pub(crate) fn set_window_as_background(conn: &mut X11Conn, sink: &Sink, window: u32) -> bool {
    let Some(property) = crate::linux::x11::modules::ewmh::state(conn).net_wm.window_type else {
        return false;
    };
    let Some(desktop) = crate::linux::x11::modules::ewmh::state(conn).net_wm.window_type_desktop else {
        return false;
    };
    let Some(state) = crate::linux::x11::modules::ewmh::state(conn).net_wm.state else {
        return false;
    };
    let Some(below) = crate::linux::x11::modules::ewmh::state(conn).net_wm.state_below else {
        return false;
    };

    conn.begin_injected_requests(2, "ewmh");

    let mut payload =
        build_change_property_payload(conn, window, property, std::slice::from_ref(&desktop));
    payload.extend_from_slice(&build_change_property_payload(
        conn,
        window,
        state,
        &[below],
    ));

    let sent = sink.send_to_server(&payload);
    // What was actually put on the wire, so it can be compared against what
    // `xprop` reports for the window.
    eprintln!(
        "[window:x11] window={window:#x} type={property:#x}->{desktop:#x} state={state:#x}->[{below:#x}] sent={sent}"
    );

    sent
}

