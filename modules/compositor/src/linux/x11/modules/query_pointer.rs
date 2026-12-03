//! QueryPointer probe module.
//!
//! This module owns the public `query_pointer` API and the
//! reply discriminator and harvests the pointer position into the pending
//! waiter.


// region: QueryPointer state

use std::sync::{Arc, Condvar, Mutex};

pub(crate) struct QueryPointerPending {
    pub(crate) result: Mutex<Option<(i16, i16)>>,
    pub(crate) condvar: Condvar,
}

#[derive(Default)]
pub(crate) struct QueryPointerState {
    pub(crate) pending: Option<Arc<crate::linux::x11::modules::query_pointer::QueryPointerPending>>,
}

pub(crate) fn state(conn: &mut X11Conn) -> &mut QueryPointerState {
    conn.ext_state()
}


pub(crate) fn query_pointer(window: u32) -> Option<(i16, i16)> {
    let fd = last_active_fd()?;
    let sink = sink_for(fd)?;
    let write_lock = sink.write_lock.as_ref()?;
    let write_guard = write_lock.lock().ok()?;

    let pending = Arc::new(crate::linux::x11::modules::query_pointer::QueryPointerPending {
        result: Mutex::new(None),
        condvar: Condvar::new(),
    });

    let (is_le, window) = {
        let m = X11_CONNS.get()?;
        let mut map = m.lock().ok()?;
        let conn = map.get_mut(&fd)?;

        crate::linux::x11::modules::query_pointer::state(conn).pending = Some(Arc::clone(&pending));

        // If window is 0, fall back to the tracked root window
        let effective_window = if window == 0 {
            if conn.root_window == 0 {
                return None;
            }
            conn.root_window
        } else {
            window
        };

        // Manually track the injected QueryPointer request sequence
        conn.server_seq = conn.server_seq.wrapping_add(1);
        conn.seq_offset = conn.seq_offset.wrapping_add(1);
        conn.injected_seqs.insert(
            conn.server_seq,
            crate::linux::x11::api::InjectedReply {
                module: NAME,
                kind: crate::linux::x11::modules::query_pointer::KIND_QUERY_POINTER,
            },
        );
        // Offset starts at the injected request's own sequence (see
        // begin_injected_requests for why this matters).
        conn.offset_transitions
            .push((conn.server_seq, conn.seq_offset));
        if conn.offset_transitions.len() > 32 {
            conn.offset_transitions.drain(0..16);
        }
        conn.injected_seqs
            .retain(|&k, _| conn.server_seq.wrapping_sub(k) < 32768);

        (conn.is_le, effective_window)
    };

    let mut payload = [0u8; 8];
    payload[0] = OP_QUERY_POINTER;
    write_u16(&mut payload[2..4], 2, is_le); // length = 2 words
    write_u32(&mut payload[4..8], window, is_le);

    if !sink.send_to_server(&payload) {
        // Roll back sequence tracking and pending state on send failure
        if let Some(m) = X11_CONNS.get()
            && let Ok(mut map) = m.lock()
            && let Some(conn) = map.get_mut(&fd)
        {
            crate::linux::x11::modules::query_pointer::state(conn).pending = None;
            conn.injected_seqs.remove(&conn.server_seq);
            conn.offset_transitions.pop();
            conn.server_seq = conn.server_seq.wrapping_sub(1);
            conn.seq_offset = conn.seq_offset.wrapping_sub(1);
        }
        return None;
    }
    // Release write lock before waiting — inbound processing in filter.rs does
    // not require the write lock, so the proxy loop can still deliver the reply.
    drop(write_guard);

    // Wait for the reply to arrive via feed_inbound
    let result = {
        let mut result_guard = pending.result.lock().ok()?;
        while result_guard.is_none() {
            let (guard, timeout_result) = pending
                .condvar
                .wait_timeout(result_guard, Duration::from_millis(500))
                .ok()?;
            result_guard = guard;
            if timeout_result.timed_out() {
                // Drop result_guard before acquiring X11_CONNS to avoid
                // deadlock: feed_inbound locks X11_CONNS → pending.result,
                // so we must not hold pending.result while locking X11_CONNS.
                drop(result_guard);
                if let Some(m) = X11_CONNS.get()
                    && let Ok(mut map) = m.lock()
                    && let Some(conn) = map.get_mut(&fd)
                {
                    crate::linux::x11::modules::query_pointer::state(conn).pending = None;
                }
                return None;
            }
        }
        *result_guard
    };

    // Clean up
    if let Some(m) = X11_CONNS.get()
        && let Ok(mut map) = m.lock()
        && let Some(conn) = map.get_mut(&fd)
    {
        crate::linux::x11::modules::query_pointer::state(conn).pending = None;
    }

    result
}


#[cfg(test)]
pub(crate) fn state_ref(conn: &X11Conn) -> &QueryPointerState {
    conn.ext_ref().expect("QueryPointer state initialized")
}

// endregion

use std::time::Duration;

use crate::linux::x11::api::wire::{OP_QUERY_POINTER, r16, write_u16, write_u32};
use crate::linux::x11::api::{REPLY, ReplyView, X11Conn, X11Module, sink_for};
use crate::linux::x11::state::{X11_CONNS, last_active_fd};

/// Module name used as the injected-reply routing key.
pub(crate) const NAME: &str = "query_pointer";

/// Reply kind recorded by the `query_pointer` injection.
pub(crate) const KIND_QUERY_POINTER: u16 = 1;

pub(crate) struct QueryPointer;

impl X11Module for QueryPointer {
    fn name(&self) -> &'static str {
        NAME
    }

    fn on_connection_open(&self, conn: &mut X11Conn) {
        conn.ext_state::<QueryPointerState>();
    }

    fn on_reply(&self, conn: &mut X11Conn, kind: u16, reply: &ReplyView) {
        if kind != KIND_QUERY_POINTER || reply.code != REPLY {
            return;
        }
        let x_at = reply.offset + 16;
        let y_at = reply.offset + 18;
        let root_x = r16(&conn.rx_buf[x_at..x_at + 2], reply.is_le) as i16;
        let root_y = r16(&conn.rx_buf[y_at..y_at + 2], reply.is_le) as i16;
        if let Some(pending) = state(conn).pending.as_ref()
            && let Ok(mut result) = pending.result.lock()
        {
            *result = Some((root_x, root_y));
            pending.condvar.notify_one();
        }
    }
}
