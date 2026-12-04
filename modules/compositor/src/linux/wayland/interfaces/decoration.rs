//! xdg-decoration interfaces.
//!
//! A converted window is answered client-side for its decoration; an ordinary
//! toplevel's decoration requests are forwarded. The translation itself lives
//! in the shadow service.


// region: Wire opcodes

pub(crate) const REQ_GET_TOPLEVEL_DECORATION: u16 = 1;
pub(crate) const REQ_DECORATION_DESTROY: u16 = 0;
pub(crate) const EVT_DECORATION_CONFIGURE: u16 = 0;
pub(crate) const DECORATION_CLIENT_SIDE: u32 = 1;

// endregion

use crate::linux::wayland::api::{Action, Ctx, Iface, Interface, shadow};

pub(crate) struct ZxdgDecorationManager;

impl Interface for ZxdgDecorationManager {
    fn name(&self) -> &'static str {
        "zxdg_decoration_manager_v1"
    }

    fn tag(&self) -> Iface {
        Iface::ZxdgDecorationManager
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        match ctx.msg.opcode {
            REQ_GET_TOPLEVEL_DECORATION => shadow::on_get_toplevel_decoration(ctx.conn, ctx.msg),
            _ => Action::Forward,
        }
    }
}

pub(crate) struct ZxdgToplevelDecoration;

impl Interface for ZxdgToplevelDecoration {
    fn name(&self) -> &'static str {
        "zxdg_toplevel_decoration_v1"
    }

    fn tag(&self) -> Iface {
        Iface::ZxdgToplevelDecoration
    }

    fn on_request(&self, ctx: &mut Ctx<'_>) -> Action {
        shadow::on_decoration_object_request(ctx.conn, ctx.msg)
    }
}
