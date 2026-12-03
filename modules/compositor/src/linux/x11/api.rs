//! Extension SDK for X11 feature modules.
//!
//! A module imports the trait, the pipeline views, its connection handle and
//! the shared request builders from here. It never reaches into the framing
//! state machine or the reply router.

/// X11 wire primitives (`r16`, `r32`, `write_u16`, `write_u32`, …).
pub(crate) mod wire {
    pub(crate) use super::super::codec::*;
}

pub(crate) use super::modules::{
    EventAction, EventView, REPLY, ReplyView, X11Module,
};
pub(crate) use crate::linux::proxy::api::{Sink, sink_for};
pub(crate) use super::request;
pub(crate) use super::state::{InjectedReply, X11Conn};
