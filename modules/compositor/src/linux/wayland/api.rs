//! Extension SDK for Wayland interface families.
//!
//! Interface modules import from here rather than reaching into the pipeline,
//! the registry, or `WaylandConn` internals. The module is the stable contract
//! between the transport and the protocol code; it is `pub(crate)` because
//! extensions are in-tree.

/// Generic Wayland framing helpers (`WlMessage`, argument accessors, opcodes).
pub(crate) mod wire {
    pub(crate) use super::super::codec::*;
}

pub(crate) use super::services::{objects, shadow};
pub(crate) use super::interfaces::{Action, Ctx, Iface, Interface};
pub(crate) use super::inject;
pub(crate) use super::outputs;
pub(crate) use super::state::WaylandConn;
