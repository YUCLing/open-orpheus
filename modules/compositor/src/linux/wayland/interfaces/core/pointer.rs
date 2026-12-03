//! Pointer events: enter/leave focus tracking and button press capture.

use crate::linux::wayland::codec::WlMessage;
use crate::linux::wayland::dispatch::{Action, Effects};
use crate::linux::wayland::interfaces::core::{
    BTN_PRESSED, EVT_AXIS, EVT_BUTTON, EVT_ENTER, EVT_LEAVE, EVT_MOTION,
};
use crate::linux::wayland::state::WaylandConn;

pub(crate) fn on_pointer_event(
    conn: &mut WaylandConn,
    msg: &WlMessage,
    fx: &mut Effects,
) -> Action {
    match msg.opcode {
        EVT_ENTER => {
            if let (Some(surf_id), Some(x), Some(y)) =
                (msg.u32_arg(12), msg.fixed_arg(16), msg.fixed_arg(20))
            {
                crate::linux::wayland::interfaces::core::input(conn).pointer_focus.insert(msg.object_id, surf_id);
                crate::linux::wayland::interfaces::core::input(conn).pointer_position.insert(msg.object_id, (x, y));
                fx.entered.push((surf_id, x, y));
            }
        }
        EVT_LEAVE => {
            crate::linux::wayland::interfaces::core::input(conn).pointer_focus.remove(&msg.object_id);
            crate::linux::wayland::interfaces::core::input(conn).pointer_position.remove(&msg.object_id);
        }
        EVT_MOTION => {
            if let (Some(x), Some(y)) = (msg.fixed_arg(12), msg.fixed_arg(16)) {
                crate::linux::wayland::interfaces::core::input(conn).pointer_position.insert(msg.object_id, (x, y));
            }
        }
        EVT_AXIS => {
            if let (Some(wl_surface_id), Some(axis)) = (
                crate::linux::wayland::interfaces::core::input(conn).pointer_focus.get(&msg.object_id).copied(),
                msg.u32_arg(12),
            ) {
                fx.pointer_axes.push((wl_surface_id, axis));
            }
        }
        EVT_BUTTON => {
            let serial = msg.u32_arg(8);
            let state = msg.u32_arg(20);
            if let (Some(serial), Some(BTN_PRESSED)) = (serial, state) {
                let surf_id = crate::linux::wayland::interfaces::core::input(conn).pointer_focus.get(&msg.object_id).copied();
                let seat_id = crate::linux::wayland::interfaces::core::input(conn).pointer_seat.get(&msg.object_id).copied();
                let position = crate::linux::wayland::interfaces::core::input(conn).pointer_position.get(&msg.object_id).copied();
                if let (Some(surf_id), Some(seat_id), Some((x, y))) = (surf_id, seat_id, position) {
                    fx.button = Some((seat_id, serial, surf_id, x, y));
                    fx.button_is_touch = false;
                }
            }
        }
        _ => {}
    }
    Action::Forward
}

#[cfg(test)]
mod tests {
    use crate::linux::wayland::test_support::{message, word};
    use super::*;

    #[test]
    fn left_and_right_clicks_both_capture_the_parent_relative_anchor() {
        const LEFT_BUTTON: u32 = 0x110;
        const RIGHT_BUTTON: u32 = 0x111;
        for button in [LEFT_BUTTON, RIGHT_BUTTON] {
            let mut conn = WaylandConn::new();
            crate::linux::wayland::interfaces::core::input(&mut conn).pointer_seat.insert(30, 2);
            crate::linux::wayland::interfaces::core::input(&mut conn).pointer_focus.insert(30, 10);
            crate::linux::wayland::interfaces::core::input(&mut conn).pointer_position.insert(30, (173, 241));
            let mut fx = Effects::default();
            let pressed = message(
                30,
                EVT_BUTTON,
                &[word(99), word(100), word(button), word(BTN_PRESSED)].concat(),
            );
            assert!(matches!(
                on_pointer_event(&mut conn, &pressed, &mut fx),
                Action::Forward
            ));
            assert_eq!(fx.button, Some((2, 99, 10, 173, 241)));
        }
    }
}
