//! XInput2 extension module: query the extension and own its reply.



// region: XInput2 state

#[derive(Default)]
pub(crate) struct XInputState {
    pub(crate) opcode: Option<u8>,
}

pub(crate) fn state(conn: &mut X11Conn) -> &mut XInputState {
    conn.ext_state()
}

pub(crate) fn state_ref(conn: &X11Conn) -> &XInputState {
    conn.ext_ref().expect("XInput state initialized")
}

// endregion

// region: XInput2 constants

pub(crate) const XI_GENERIC_EVENT: u8 = 35;
pub(crate) const XI_EV_TOUCH_BEGIN: u16 = 18;
pub(crate) const XI_EV_TOUCH_END: u16 = 20;
pub(crate) const XI_ALLOW_EVENTS: u8 = 53;
pub(crate) const XI_REJECT_TOUCH: u32 = 7;

// endregion

use crate::linux::x11::api::{REPLY, ReplyView, X11Conn, X11Module, request};

const KIND_XINPUT: u16 = 1;

pub(crate) struct XInput2;

impl X11Module for XInput2 {
    fn name(&self) -> &'static str {
        "xinput2"
    }

    fn on_connection_open(&self, conn: &mut X11Conn) {
        conn.ext_state::<XInputState>();
    }

    fn setup(&self, conn: &mut X11Conn) -> Vec<Vec<u8>> {
        vec![request::query_extension(
            conn,
            "XInputExtension",
            self.name(),
            KIND_XINPUT,
        )]
    }

    fn on_reply(&self, conn: &mut X11Conn, kind: u16, reply: &ReplyView) {
        if kind != KIND_XINPUT || reply.code != REPLY {
            return;
        }
        let at = reply.offset + 8;
        let present = conn.rx_buf[at] != 0;
        if present {
            state(conn).opcode = Some(conn.rx_buf[at + 1]);
        }
    }
}
