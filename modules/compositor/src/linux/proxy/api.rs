//! Extension SDK for display protocols.
//!
//! Display protocols (Wayland, X11, a future display server) import from this
//! module rather than reaching into the transport. It is deliberately small:
//! the protocol contract, the wire-chunk vocabulary, and the injection handle.
//!
//! Only the in-tree display protocols use it; it is `pub(crate)` and is not a
//! public Rust or N-API surface.

pub(crate) use super::{
    Cmsg, ConnectionHandler, Direction, Filtered, Protocol, Sink, register_protocols, sink_for,
};
