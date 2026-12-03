//! SHAPE extension module: query the extension and own its reply.

use crate::linux::Rect;
use crate::linux::x11::api::wire::{write_u16, write_u32};
use crate::linux::x11::api::{REPLY, ReplyView, Sink, X11Conn, X11Module, request};


// region: SHAPE state

#[derive(Default)]
pub(crate) struct ShapeState {
    pub(crate) opcode: Option<u8>,
}

pub(crate) fn state(conn: &mut X11Conn) -> &mut ShapeState {
    conn.ext_state()
}


// endregion

// region: SHAPE opcodes

const KIND_SHAPE: u16 = 1;
pub(crate) const SHAPE_RECTANGLES: u8 = 1;
pub(crate) const SHAPE_SET: u8 = 0;

// endregion

pub(crate) struct Shape;

impl X11Module for Shape {
    fn name(&self) -> &'static str {
        "shape"
    }

    fn on_connection_open(&self, conn: &mut X11Conn) {
        conn.ext_state::<ShapeState>();
    }

    fn setup(&self, conn: &mut X11Conn) -> Vec<Vec<u8>> {
        vec![request::query_extension(
            conn,
            "SHAPE",
            self.name(),
            KIND_SHAPE,
        )]
    }

    fn on_reply(&self, conn: &mut X11Conn, kind: u16, reply: &ReplyView) {
        if kind != KIND_SHAPE || reply.code != REPLY {
            return;
        }
        let at = reply.offset + 8;
        let present = conn.rx_buf[at] != 0;
        if present {
            state(conn).opcode = Some(conn.rx_buf[at + 1]);
        }
    }
}

pub(crate) fn set_input_region(
    conn: &mut X11Conn,
    sink: &Sink,
    window: u32,
    rects: Option<&[Rect]>,
) -> bool {
    let Some(shape_opcode) = crate::linux::x11::modules::shape::state(conn).opcode else {
        return false;
    };

    conn.begin_injected_requests(1, "shape");

    let is_le = conn.is_le;

    if let Some(rects) = rects {
        let num_rects = rects.len();
        let length = 4 + num_rects * 2;
        let mut payload = vec![0u8; length * 4];

        payload[0] = shape_opcode;
        payload[1] = SHAPE_RECTANGLES;
        write_u16(&mut payload[2..4], length as u16, is_le);
        payload[4] = SHAPE_SET;
        payload[5] = 2; // destination_kind = ShapeInput
        payload[6] = 0; // ordering = UnSorted
        payload[7] = 0; // pad
        write_u32(&mut payload[8..12], window, is_le);
        write_u16(&mut payload[12..14], 0, is_le); // x_offset
        write_u16(&mut payload[14..16], 0, is_le); // y_offset

        for (i, r) in rects.iter().enumerate() {
            let off = 16 + i * 8;
            write_u16(&mut payload[off..off + 2], r.x as u16, is_le);
            write_u16(&mut payload[off + 2..off + 4], r.y as u16, is_le);
            write_u16(&mut payload[off + 4..off + 6], r.w as u16, is_le);
            write_u16(&mut payload[off + 6..off + 8], r.h as u16, is_le);
        }
        sink.send_to_server(&payload)
    } else {
        let mut payload = [0u8; 20];

        payload[0] = shape_opcode;
        payload[1] = 2; // ShapeMask
        write_u16(&mut payload[2..4], 5, is_le); // length: 5 words = 20 bytes
        payload[4] = SHAPE_SET;
        payload[5] = 2; // destination_kind = ShapeInput
        payload[6] = 0; // pad
        payload[7] = 0; // pad
        write_u32(&mut payload[8..12], window, is_le);
        write_u16(&mut payload[12..14], 0, is_le); // x_offset
        write_u16(&mut payload[14..16], 0, is_le); // y_offset
        write_u32(&mut payload[16..20], 0, is_le); // source_bitmap = None (0) defaults region reset

        sink.send_to_server(&payload)
    }
}
