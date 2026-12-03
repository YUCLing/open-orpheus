//! Touch events: capture `wl_touch.down` presses so a drag can be started
//! with the same serial mechanism used for pointer buttons.

use crate::linux::wayland::codec::WlMessage;
use crate::linux::wayland::dispatch::{Action, Effects};
use crate::linux::wayland::interfaces::core::EVT_TOUCH_DOWN;
use crate::linux::wayland::state::WaylandConn;

pub(crate) fn on_touch_event(conn: &mut WaylandConn, msg: &WlMessage, fx: &mut Effects) -> Action {
    if msg.opcode == EVT_TOUCH_DOWN {
        // wl_touch.down(serial, time, surface, id, x, y): with message
        // offsets relative to the full 8-byte header, serial@8,
        // surface@16. Mirrors the pointer `enter`/`button` capture: the
        // seat owning the touch object is resolved via `touch_seat`.
        let serial = msg.u32_arg(8);
        let surf_id = msg.u32_arg(16);
        if let (Some(serial), Some(surf_id)) = (serial, surf_id) {
            let seat_id = crate::linux::wayland::interfaces::core::input(conn).touch_seat.get(&msg.object_id).copied();
            if let (Some(seat_id), Some(x), Some(y)) =
                (seat_id, msg.fixed_arg(24), msg.fixed_arg(28))
            {
                fx.button = Some((seat_id, serial, surf_id, x, y));
                fx.button_is_touch = true;
            }
        }
    }
    Action::Forward
}
