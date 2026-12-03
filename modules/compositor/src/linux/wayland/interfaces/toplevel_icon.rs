//! xdg-toplevel-icon interface.
//!
//! A converted window's icon assignment must never reach the compositor,
//! because the toplevel it names does not exist there. The shadow service
//! decides; this module is the registry entry point.


// region: Wire opcodes

pub(crate) const REQ_SET_ICON: u16 = 2;

// endregion

use crate::linux::wayland::api::{Action, Ctx, Iface, Interface, shadow};

pub(crate) struct XdgToplevelIconManager;

impl Interface for XdgToplevelIconManager {
    fn name(&self) -> &'static str {
        "xdg_toplevel_icon_manager_v1"
    }

    fn tag(&self) -> Iface {
        Iface::XdgToplevelIconManager
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_SET_ICON => shadow::on_set_icon(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }
}
