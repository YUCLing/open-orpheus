//! Replies to injected requests: drop them and route them to the module that
//! injected the request.

use super::modules::{self, ReplyView};
use super::state::X11Conn;

/// Handles a reply/error to one of our injected requests.
///
/// `off` is the offset of the message header within `conn.rx_buf`, and
/// `inspect_len` the number of bytes the parser has validated for inspection.
/// Returns `true` when the message is a reply to an injected request and must
/// be dropped; harvesting happens as a side effect in the owning module.
pub(crate) fn on_reply(
    conn: &mut X11Conn,
    code: u8,
    seq: u16,
    off: usize,
    inspect_len: usize,
) -> bool {
    let Some(injected) = conn.injected_seqs.remove(&seq) else {
        return false;
    };

    let reply = ReplyView {
        code,
        sequence: seq,
        offset: off,
        inspect_len,
        is_le: conn.is_le,
    };
    modules::on_reply(conn, injected.module, injected.kind, &reply);
    true
}
