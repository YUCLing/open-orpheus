//! X11 injection facade.
//!
//! The implementations live with the feature module that owns them: EWMH move
//! and background requests in `modules::ewmh`, input regions in `modules::shape`
//! and pointer queries in `modules::query_pointer`. The test suite for the
//! injection paths stays here because it exercises them together.

pub(crate) use super::super::modules::ewmh::{move_window, set_window_as_background};
#[cfg(test)]
pub(crate) use super::super::modules::ewmh::{
    build_allow_touch_reject, build_change_property_payload, build_moveresize_move_payload,
    build_release, build_touch_end,
};
pub(crate) use super::super::modules::query_pointer::query_pointer;
pub(crate) use super::super::modules::shape::set_input_region;

#[cfg(test)]
mod tests {
    use crate::linux::Rect;
    use crate::linux::proxy::api::Sink;
    use crate::linux::x11::state::*;
    use crate::linux::x11::modules::xinput2::{
        XI_ALLOW_EVENTS, XI_EV_TOUCH_BEGIN, XI_EV_TOUCH_END, XI_GENERIC_EVENT, XI_REJECT_TOUCH,
    };
    use std::io::Read;
    use std::os::fd::{AsRawFd, RawFd};
    use std::os::unix::net::UnixStream;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use crate::linux::proxy::SINKS;

    use crate::linux::x11::codec::*;
    use crate::linux::x11::pipeline::feed_inbound;
    use crate::linux::x11::state::X11Conn;
    use super::*;

    /// A connection that is ready to have a drag or a shape change injected.
    fn conn() -> X11Conn {
        let mut conn = X11Conn::new();
        conn.is_le = true;
        conn.root_window = 0x1000;
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_x = 10;
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).root_y = 20;
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).button = 1;
        crate::linux::x11::modules::ewmh::state(&mut conn).net_wm_moveresize = Some(0xABCD);
        crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.window_type = Some(0x11);
        crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.window_type_desktop = Some(0x12);
        crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.state = Some(0x13);
        crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.state_below = Some(0x14);
        crate::linux::x11::modules::shape::state(&mut conn).opcode = Some(130);
        crate::linux::x11::modules::xinput2::state(&mut conn).opcode = Some(131);
        conn
    }

    /// A core `ButtonPress` (event code 4) of the usual 32 bytes.
    fn core_press(detail: u8) -> Vec<u8> {
        let mut buf = vec![0u8; 32];
        buf[0] = 4;
        buf[1] = detail;
        buf
    }

    /// An XI2 `XI_TouchBegin` (GenericEvent, evtype 18).
    fn touch_begin() -> Vec<u8> {
        let mut buf = vec![0u8; 40];
        buf[0] = XI_GENERIC_EVENT;
        write_u16(&mut buf[8..10], XI_EV_TOUCH_BEGIN, true);
        write_u16(&mut buf[10..12], 9, true); // deviceid
        write_u32(&mut buf[16..20], 0x77, true); // touch id
        write_u32(&mut buf[20..24], 0x1000, true); // root
        write_u32(&mut buf[24..28], 0x2000, true); // event window
        buf
    }

    /// A sink whose server-bound writes land in the returned socket.
    ///
    /// `Sink` only stores the raw descriptor, so ownership of the socket has to
    /// stay with the test: handing out the number and forgetting the socket (as
    /// this helper used to) leaks one descriptor per call, and a long-running
    /// test process would eventually run out of them.
    struct OpenSink {
        sink: Sink,
        _server: UnixStream,
    }

    impl std::ops::Deref for OpenSink {
        type Target = Sink;

        fn deref(&self) -> &Sink {
            &self.sink
        }
    }

    fn sink() -> (OpenSink, UnixStream) {
        let (server, peer) = UnixStream::pair().expect("socketpair");
        peer.set_nonblocking(true).expect("nonblocking");
        (
            OpenSink {
                sink: Sink {
                    real_fd: server.as_raw_fd(),
                    app_fd: server.as_raw_fd(),
                    write_lock: Some(Arc::new(Mutex::new(()))),
                },
                _server: server,
            },
            peer,
        )
    }

    /// A sink whose server-bound writes fail, because the fd is closed.
    /// A sink whose server-bound writes always fail.
    ///
    /// The descriptor is one that can never be valid. Closing a freshly opened
    /// socket would work too, but it frees that number: a test starting at the
    /// same time can reallocate it, making the "dead" descriptor live again and
    /// sending the payload into that test's socket.
    fn dead_sink() -> Sink {
        Sink {
            real_fd: -1,
            app_fd: -1,
            write_lock: Some(Arc::new(Mutex::new(()))),
        }
    }

    /// Everything written to the sink so far.
    fn received(peer: &mut UnixStream) -> Vec<u8> {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = peer.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        out
    }

    /// A `QueryPointer` reply for `seq` reporting `(x, y)`.
    fn pointer_reply(seq: u16, x: i16, y: i16) -> Vec<u8> {
        let mut buf = vec![0u8; 32];
        buf[0] = 1; // Reply
        write_u16(&mut buf[2..4], seq, true);
        write_u16(&mut buf[16..18], x as u16, true);
        write_u16(&mut buf[18..20], y as u16, true);
        buf
    }

    #[test]
    fn a_core_press_becomes_a_release_of_the_same_button() {
        let press = core_press(3);
        let release = build_release(&press, true).expect("always derivable");

        assert_eq!(release[0], 5, "ButtonPress becomes ButtonRelease");
        assert_eq!(release[1], 3, "the button is preserved");
        assert_eq!(&release[2..], &press[2..], "nothing else changes");
    }

    #[test]
    fn an_xi2_press_becomes_an_xi2_release() {
        let mut press = touch_begin();
        write_u16(&mut press[8..10], 4, true); // XI_ButtonPress
        let release = build_release(&press, true).expect("derivable");

        assert_eq!(r16(&release[8..10], true), 5, "XI_ButtonRelease");
        assert_eq!(release[0], XI_GENERIC_EVENT, "the event code is untouched");
        assert_eq!(&release[10..], &press[10..]);
    }

    #[test]
    fn a_touch_begin_becomes_a_touch_end() {
        let begin = touch_begin();
        let end = build_touch_end(&begin, true).expect("derivable");

        assert_eq!(r16(&end[8..10], true), XI_EV_TOUCH_END);
        assert_eq!(end.len(), begin.len(), "same message, different type");
        assert_eq!(&end[10..], &begin[10..], "the touch id is preserved");

        assert!(build_touch_end(&begin[..9], true).is_none(), "too short");
    }

    #[test]
    fn rejecting_a_touch_reuses_the_device_and_window() {
        let begin = touch_begin();
        let conn = conn();
        let request = build_allow_touch_reject(&conn, &begin);

        assert_eq!(request.len(), 24);
        assert_eq!(request[0], 131, "the XI extension opcode");
        assert_eq!(request[1], XI_ALLOW_EVENTS);
        assert_eq!(r16(&request[2..4], true), 6, "6 words");
        assert_eq!(r16(&request[4..6], true), 9, "the originating device");
        assert_eq!(r32(&request[8..12], true), XI_REJECT_TOUCH);
        assert_eq!(r32(&request[12..16], true), 0, "CurrentTime");
        assert_eq!(r32(&request[16..20], true), 0x77, "the touch id");
        assert_eq!(
            r32(&request[20..24], true),
            0x2000,
            "the window the touch was delivered to"
        );
    }

    #[test]
    fn a_short_touch_begin_falls_back_to_the_root_window() {
        let begin = touch_begin()[..24].to_vec();
        let conn = conn();

        let request = build_allow_touch_reject(&conn, &begin);

        assert_eq!(r32(&request[20..24], true), 0x1000, "the root window");
    }

    #[test]
    fn the_move_payload_grabs_sends_and_flushes() {
        let conn = conn();
        let payload = build_moveresize_move_payload(&conn, 0x5000, 0xABCD);

        assert_eq!(payload.len(), 56, "3 requests in one write");

        // UngrabPointer: 2 words, PointerWindow.
        assert_eq!(&payload[0..8], &[27, 0, 2, 0, 0, 0, 0, 0]);

        // SendEvent wrapping the ClientMessage.
        assert_eq!(payload[8], 25, "SendEvent");
        assert_eq!(payload[9], 0, "propagate = false");
        assert_eq!(r16(&payload[10..12], true), 11, "11 words");
        assert_eq!(r32(&payload[12..16], true), 0x1000, "to the root window");
        assert_eq!(r32(&payload[16..20], true), 0x180000, "substructure mask");
        assert_eq!(payload[20], 33, "ClientMessage");
        assert_eq!(payload[21], 32, "32-bit format");
        assert_eq!(r32(&payload[24..28], true), 0x5000, "the window");
        assert_eq!(r32(&payload[28..32], true), 0xABCD, "the atom");
        assert_eq!(r32(&payload[32..36], true), 10, "root x");
        assert_eq!(r32(&payload[36..40], true), 20, "root y");
        assert_eq!(r32(&payload[40..44], true), 8, "_NET_WM_MOVERESIZE_MOVE");
        assert_eq!(r32(&payload[44..48], true), 1, "button 1");
        assert_eq!(r32(&payload[48..52], true), 1, "source = application");

        // GetInputFocus flushes the client's queue.
        assert_eq!(&payload[52..56], &[43, 0, 1, 0]);
    }

    #[test]
    fn a_button_drag_replays_a_release() {
        let (sink, mut peer) = sink();
        let mut conn = conn();
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_gesture = Some(crate::linux::x11::modules::pointer_gestures::GestureKind::Button);
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_button_press = Some(core_press(1));

        assert!(move_window(&mut conn, &sink, 0x5000));

        assert_eq!(received(&mut peer).len(), 56);
        assert_eq!(conn.pending_inbound.len(), 32, "a release is queued");
        assert_eq!(conn.pending_inbound[0], 5, "ButtonRelease");
        assert_eq!(conn.seq_offset, 3, "three injected requests");
        assert_eq!(
            conn.injected_seqs
                .values()
                .filter(|reply| reply.kind == 0)
                .count(),
            3
        );
    }

    #[test]
    fn a_touch_drag_rejects_the_sequence_and_ends_it() {
        let (sink, mut peer) = sink();
        let mut conn = conn();
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_gesture = Some(crate::linux::x11::modules::pointer_gestures::GestureKind::TouchBegin);
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_touch_begin = Some(touch_begin());

        assert!(move_window(&mut conn, &sink, 0x5000));

        assert_eq!(
            received(&mut peer).len(),
            56 + 24,
            "plus the reject request"
        );
        assert_eq!(r16(&conn.pending_inbound[8..10], true), XI_EV_TOUCH_END);
        assert_eq!(conn.seq_offset, 4, "four injected requests");
    }

    #[test]
    fn a_touch_without_the_xi_extension_falls_back_to_a_release() {
        let (sink, mut peer) = sink();
        let mut conn = conn();
        crate::linux::x11::modules::xinput2::state(&mut conn).opcode = None;
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_gesture = Some(crate::linux::x11::modules::pointer_gestures::GestureKind::TouchBegin);
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_touch_begin = Some(touch_begin());
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_button_press = Some(core_press(1));

        assert!(move_window(&mut conn, &sink, 0x5000));

        assert_eq!(received(&mut peer).len(), 56, "no reject request");
        assert_eq!(conn.pending_inbound[0], 5, "a ButtonRelease instead");
    }

    #[test]
    fn a_drag_needs_an_atom_and_a_root_window() {
        let (sink, mut peer) = sink();

        let mut without_atom = conn();
        crate::linux::x11::modules::ewmh::state(&mut without_atom).net_wm_moveresize = None;
        assert!(!move_window(&mut without_atom, &sink, 0x5000));
        assert!(without_atom.pending_inbound.is_empty());

        let mut without_root = conn();
        without_root.root_window = 0;
        assert!(!move_window(&mut without_root, &sink, 0x5000));

        assert!(received(&mut peer).is_empty(), "nothing was sent");
    }

    #[test]
    fn a_failed_drag_send_is_reported() {
        let sink = dead_sink();
        let mut conn = conn();
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_gesture = Some(crate::linux::x11::modules::pointer_gestures::GestureKind::Button);
        crate::linux::x11::modules::pointer_gestures::state(&mut conn).last_button_press = Some(core_press(1));

        assert!(!move_window(&mut conn, &sink, 0x5000));
    }

    #[test]
    fn shape_rectangles_carry_every_rect() {
        let (sink, mut peer) = sink();
        let mut conn = conn();
        let rects = [
            Rect {
                x: 1,
                y: 2,
                w: 3,
                h: 4,
            },
            Rect {
                x: 5,
                y: 6,
                w: 7,
                h: 8,
            },
        ];

        assert!(set_input_region(&mut conn, &sink, 0x5000, Some(&rects)));

        let sent = received(&mut peer);
        assert_eq!(
            sent.len(),
            (4 + rects.len() * 2) * 4,
            "4 + 2 words per rect"
        );
        assert_eq!(sent[0], 130, "the SHAPE opcode");
        assert_eq!(sent[1], 1, "ShapeRectangles");
        assert_eq!(r16(&sent[2..4], true), 8, "8 words");
        assert_eq!(sent[4], 0, "ShapeSet");
        assert_eq!(sent[5], 2, "ShapeInput");
        assert_eq!(r32(&sent[8..12], true), 0x5000);
        assert_eq!(r16(&sent[12..14], true), 0, "x offset");
        assert_eq!(r16(&sent[14..16], true), 0, "y offset");
        assert_eq!(
            &sent[16..32],
            &[1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 8, 0],
            "rects are 4 unsigned 16-bit values"
        );
        assert_eq!(conn.seq_offset, 1, "one injected request");
    }

    #[test]
    fn a_null_region_resets_the_shape() {
        let (sink, mut peer) = sink();
        let mut conn = conn();

        assert!(set_input_region(&mut conn, &sink, 0x5000, None));

        let sent = received(&mut peer);
        assert_eq!(sent.len(), 20);
        assert_eq!(sent[1], 2, "ShapeMask");
        assert_eq!(r16(&sent[2..4], true), 5, "5 words");
        assert_eq!(r32(&sent[8..12], true), 0x5000);
        assert_eq!(r32(&sent[16..20], true), 0, "source_bitmap = None");
    }

    #[test]
    fn a_change_property_carries_the_atom_in_the_clients_byte_order() {
        for le in [true, false] {
            let mut conn = conn();
            conn.is_le = le;

            let payload = build_change_property_payload(&conn, 0x5000, 0x11, &[0x12]);

            assert_eq!(payload.len(), 28, "7 words for a one-atom property");
            assert_eq!(payload[0], 18, "ChangeProperty");
            assert_eq!(payload[1], 0, "mode = Replace");
            assert_eq!(r16(&payload[2..4], le), 7, "7 words");
            assert_eq!(r32(&payload[4..8], le), 0x5000, "the window");
            assert_eq!(r32(&payload[8..12], le), 0x11, "the property atom");
            assert_eq!(r32(&payload[12..16], le), 4, "type = XA_ATOM");
            assert_eq!(payload[16], 32, "format");
            assert_eq!(&payload[17..20], &[0, 0, 0], "pad");
            assert_eq!(r32(&payload[20..24], le), 1, "one value");
            assert_eq!(r32(&payload[24..28], le), 0x12, "the value");
        }
    }

    #[test]
    fn background_writes_the_type_then_below() {
        let (sink, mut peer) = sink();
        let mut conn = conn();

        assert!(set_window_as_background(&mut conn, &sink, 0x5000));

        let sent = received(&mut peer);
        assert_eq!(sent.len(), 56, "two 28-byte writes");

        // _NET_WM_WINDOW_TYPE = _NET_WM_WINDOW_TYPE_DESKTOP
        assert_eq!(sent[0], 18, "ChangeProperty");
        assert_eq!(r16(&sent[2..4], true), 7, "7 words");
        assert_eq!(r32(&sent[4..8], true), 0x5000, "the window");
        assert_eq!(r32(&sent[8..12], true), 0x11, "the type property");
        assert_eq!(r32(&sent[20..24], true), 1, "one value");
        assert_eq!(r32(&sent[24..28], true), 0x12, "desktop");

        // _NET_WM_STATE = _NET_WM_STATE_BELOW
        assert_eq!(sent[28], 18, "ChangeProperty");
        assert_eq!(r16(&sent[30..32], true), 7, "7 words");
        assert_eq!(r32(&sent[32..36], true), 0x5000, "the window");
        assert_eq!(r32(&sent[36..40], true), 0x13, "the state property");
        assert_eq!(r32(&sent[48..52], true), 1, "one state");
        assert_eq!(r16(&sent[30..32], true), 7, "7 words");
        assert_eq!(r32(&sent[52..56], true), 0x14, "below");

        assert_eq!(conn.seq_offset, 2, "two injected requests");
        assert_eq!(
            conn.injected_seqs
                .values()
                .filter(|reply| reply.kind == 0)
                .count(),
            2
        );
    }

    #[test]
    fn background_needs_every_atom() {
        let (sink, mut peer) = sink();

        for missing in 0..4 {
            let mut conn = conn();
            match missing {
                0 => crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.window_type = None,
                1 => crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.window_type_desktop = None,
                2 => crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.state = None,
                _ => crate::linux::x11::modules::ewmh::state(&mut conn).net_wm.state_below = None,
            }

            assert!(
                !set_window_as_background(&mut conn, &sink, 0x5000),
                "missing atom {missing}"
            );
            assert_eq!(conn.seq_offset, 0, "nothing was recorded as injected");
        }

        assert!(received(&mut peer).is_empty(), "nothing was sent");
    }

    #[test]
    fn a_failed_background_send_is_reported() {
        let sink = dead_sink();
        let mut conn = conn();

        // Like `set_input_region`, the sequence bookkeeping is not rolled back
        // on a failed send; there is no path that resynchronises the stream.
        assert!(!set_window_as_background(&mut conn, &sink, 0x5000));
        assert_eq!(conn.seq_offset, 2);
    }

    #[test]
    fn a_region_needs_the_shape_extension() {
        let (sink, mut peer) = sink();
        let mut conn = conn();
        crate::linux::x11::modules::shape::state(&mut conn).opcode = None;

        assert!(!set_input_region(&mut conn, &sink, 0x5000, None));
        assert!(!set_input_region(
            &mut conn,
            &sink,
            0x5000,
            Some(&[Rect {
                x: 1,
                y: 2,
                w: 3,
                h: 4
            }])
        ));
        assert!(received(&mut peer).is_empty());
    }

    /// A fixture for the injection paths that go through the global registries.
    struct QueryFixture {
        /// Held to keep the socketpair's other end open, so writes to the sink
        /// cannot fail with EPIPE.
        _peer: UnixStream,
        /// Owns the descriptor the registries are keyed by. `Drop` cleans the
        /// registries first, then this field closes the socket — forgetting it
        /// instead would leak one descriptor per fixture.
        _server: UnixStream,
        fd: RawFd,
    }

    impl QueryFixture {
        fn new() -> Self {
            init_state();
            let (server, peer) = UnixStream::pair().expect("socketpair");
            peer.set_nonblocking(true).expect("nonblocking");
            let fd = server.as_raw_fd();

            let mut state = conn();
            state.server_seq = 1;
            state.seq_offset = 0;
            // A query only happens on an established connection, so the inbound
            // parser must not still be waiting for the setup handshake (that is
            // covered by the filter tests).
            state.rx_state = State::Connected;

            X11_CONNS
                .get()
                .expect("initialised")
                .lock()
                .unwrap()
                .insert(fd, state);
            SINKS.get_or_init(Default::default).lock().unwrap().insert(
                fd,
                Sink {
                    real_fd: fd,
                    app_fd: fd,
                    write_lock: Some(Arc::new(Mutex::new(()))),
                },
            );
            LAST_ACTIVE_FD
                .get_or_init(Default::default)
                .lock()
                .unwrap()
                .replace(fd);

            Self {
                _peer: peer,
                _server: server,
                fd,
            }
        }

        /// The sequence the injected `QueryPointer` was given.
        fn injected_sequence(&self) -> Option<u16> {
            let map = X11_CONNS.get()?.lock().ok()?;
            let conn = map.get(&self.fd)?;
            conn.injected_seqs
                .iter()
                .find(|(_, reply)| reply.kind == crate::linux::x11::modules::query_pointer::KIND_QUERY_POINTER)
                .map(|(seq, _)| *seq)
        }

        fn with_conn<T>(&self, check: impl FnOnce(&X11Conn) -> T) -> T {
            let map = X11_CONNS.get().expect("initialised");
            let guard = map.lock().unwrap();
            check(guard.get(&self.fd).expect("a connection"))
        }
    }

    impl Drop for QueryFixture {
        fn drop(&mut self) {
            if let Some(m) = X11_CONNS.get() {
                m.lock().unwrap().remove(&self.fd);
            }
            if let Some(m) = SINKS.get() {
                m.lock().unwrap().remove(&self.fd);
            }
            if let Some(m) = LAST_ACTIVE_FD.get() {
                m.lock().unwrap().take();
            }
        }
    }

    #[test]
    fn a_pointer_query_waits_for_its_reply() {
        let _serial = lock_globals();
        let fixture = QueryFixture::new();
        let fd = fixture.fd;

        let query = std::thread::spawn(move || query_pointer(0));

        // Wait for the request to be recorded, then answer it.
        let deadline = Instant::now() + Duration::from_secs(2);
        let seq = loop {
            if let Some(seq) = fixture.injected_sequence() {
                break seq;
            }
            assert!(Instant::now() < deadline, "the query was never injected");
            std::thread::sleep(Duration::from_millis(5));
        };

        assert_eq!(
            feed_inbound(fd, &pointer_reply(seq, -7, 9), None)
                .expect("never tears down")
                .data,
            Vec::<u8>::new(),
            "the reply is dropped rather than forwarded"
        );

        assert_eq!(query.join().expect("no panic"), Some((-7, 9)));
        assert!(
            fixture.with_conn(|c| crate::linux::x11::modules::query_pointer::state_ref(c).pending.is_none()),
            "the pending query is cleared"
        );
    }

    #[test]
    fn a_pointer_query_that_cannot_be_sent_rolls_back() {
        let _serial = lock_globals();
        let fixture = QueryFixture::new();
        let before = fixture.with_conn(|c| (c.server_seq, c.seq_offset));

        // Break the sink so the request fails. The descriptor is deliberately
        // one that never existed rather than a freshly closed socket: `close` is
        // symbol-hooked in this crate, so calling it while holding the SINKS lock
        // below would re-enter that same lock and deadlock the test.
        SINKS.get().unwrap().lock().unwrap().insert(
            fixture.fd,
            Sink {
                real_fd: -1,
                app_fd: fixture.fd,
                write_lock: Some(Arc::new(Mutex::new(()))),
            },
        );

        assert_eq!(query_pointer(0), None);

        assert_eq!(
            fixture.with_conn(|c| (c.server_seq, c.seq_offset)),
            before,
            "the sequence bookkeeping is rolled back"
        );
        assert!(fixture.with_conn(|c| crate::linux::x11::modules::query_pointer::state_ref(c).pending.is_none()));
        assert!(fixture.injected_sequence().is_none());
    }

    #[test]
    fn a_pointer_query_gives_up_when_no_reply_arrives() {
        let _serial = lock_globals();
        let fixture = QueryFixture::new();

        let started = Instant::now();
        assert_eq!(query_pointer(0), None);

        assert!(
            started.elapsed() >= Duration::from_millis(450),
            "it waits for the reply before giving up"
        );
        assert!(fixture.with_conn(|c| crate::linux::x11::modules::query_pointer::state_ref(c).pending.is_none()));
    }

    #[test]
    fn a_pointer_query_needs_a_connection_and_a_sink() {
        let _serial = lock_globals();
        init_state();
        if let Some(m) = LAST_ACTIVE_FD.get() {
            m.lock().unwrap().take();
        }

        assert_eq!(query_pointer(0), None, "no active fd");
    }
}
// endregion
