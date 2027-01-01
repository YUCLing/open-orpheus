//! Unix implementation: unprivileged `SOCK_DGRAM` ICMP sockets only.
//!
//! - Linux ping sockets deliver only the ICMP payload on the normal receive
//!   path; TTL-expired errors arrive on the socket error queue (`IP_RECVERR`).
//! - macOS ping sockets deliver the outer IP header followed by the ICMP
//!   payload, including Time Exceeded replies on the normal receive path.
//!
//! Both the echo identifier and the identifier chosen by the kernel may be
//! rewritten for ping sockets; we only rely on the sequence number and on the
//! reply coming back on our own socket.

#[cfg(target_os = "macos")]
use std::ffi::CStr;
use std::io::Error as IoError;
use std::mem::{size_of, zeroed};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use libc::{c_int, c_void, socklen_t};

use crate::types::{Hop, InterfaceInfo, InterfaceKind};

const PAYLOAD: &[u8] = b"orpheus-probe";

// region: Interface classification

fn validate_if_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\0')
        || name.len() >= libc::IFNAMSIZ
    {
        return Err(format!(
            "ERR_INTERFACE_QUERY: invalid interface name: {name}"
        ));
    }
    Ok(())
}

pub fn classify(name: &str) -> Result<&'static str, String> {
    validate_if_name(name)?;
    #[cfg(target_os = "linux")]
    {
        linux_classify(name)
    }
    #[cfg(target_os = "macos")]
    {
        mac_classify(name)
    }
}

pub fn interfaces() -> Result<Vec<InterfaceInfo>, String> {
    #[cfg(target_os = "linux")]
    {
        linux_interfaces()
    }
    #[cfg(target_os = "macos")]
    {
        mac_interfaces()
    }
}

fn make_interface(name: String, kind: &'static str) -> InterfaceInfo {
    InterfaceInfo {
        name,
        kind: InterfaceKind::from_wire(kind).expect("native interface kind"),
        if_type: None,
        adapter_name: None,
    }
}

// endregion
// region: Linux: sysfs link-type classification

#[cfg(target_os = "linux")]
fn linux_entry_exists(path: &str, what: &str) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("ERR_INTERFACE_QUERY: {what}: {error}")),
    }
}

#[cfg(target_os = "linux")]
fn linux_classify(name: &str) -> Result<&'static str, String> {
    let base = format!("/sys/class/net/{name}");
    if !linux_entry_exists(&base, "interface")? {
        return Err(format!("ERR_INTERFACE_QUERY: no such interface: {name}"));
    }
    if linux_entry_exists(&format!("{base}/wireless"), "wireless")? {
        return Ok("wifi");
    }
    if linux_entry_exists(&format!("{base}/device"), "device")? {
        return Ok("ethernet");
    }
    Ok("unknown")
}

#[cfg(target_os = "linux")]
fn linux_interfaces() -> Result<Vec<InterfaceInfo>, String> {
    let mut result = Vec::new();
    let entries = std::fs::read_dir("/sys/class/net")
        .map_err(|error| format!("ERR_INTERFACE_QUERY: read /sys/class/net: {error}"))?;
    for entry in entries {
        let entry =
            entry.map_err(|error| format!("ERR_INTERFACE_QUERY: read /sys/class/net: {error}"))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "ERR_INTERFACE_QUERY: non-UTF-8 interface name".to_owned())?;
        let kind = linux_classify(&name)?;
        result.push(make_interface(name, kind));
    }
    Ok(result)
}

// endregion
// region: macOS: SIOCGIFMEDIA link-type classification

#[cfg(target_os = "macos")]
#[repr(C, packed(4))]
struct IfMediaReq {
    ifm_name: [libc::c_char; libc::IFNAMSIZ],
    ifm_current: libc::c_int,
    ifm_mask: libc::c_int,
    ifm_status: libc::c_int,
    ifm_active: libc::c_int,
    ifm_count: libc::c_int,
    ifm_ulist: *mut libc::c_int,
}

#[cfg(target_os = "macos")]
const IFM_NMASK: libc::c_int = 0x0000_00e0;
#[cfg(target_os = "macos")]
const IFM_ETHER: libc::c_int = 0x0000_0020;
#[cfg(target_os = "macos")]
const IFM_IEEE80211: libc::c_int = 0x0000_0080;

struct Socket(c_int);

impl Drop for Socket {
    fn drop(&mut self) {
        unsafe {
            libc::close(self.0);
        }
    }
}

#[cfg(target_os = "macos")]
fn mac_media_request(fd: c_int, name: &str) -> Result<Option<libc::c_int>, String> {
    let mut request: IfMediaReq = unsafe { zeroed() };
    let bytes = name.as_bytes();
    let base = &mut request as *mut IfMediaReq as *mut u8;
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len());
    }
    let rc = unsafe {
        libc::ioctl(
            fd,
            libc::SIOCGIFMEDIA as libc::c_ulong,
            &mut request as *mut IfMediaReq,
        )
    };
    if rc < 0 {
        let error = IoError::last_os_error();
        return match error.raw_os_error() {
            Some(errno) if errno == libc::ENXIO => {
                Err(format!("ERR_INTERFACE_QUERY: no such interface: {name}"))
            }
            Some(errno)
                if errno == libc::ENOTTY
                    || errno == libc::EOPNOTSUPP
                    || errno == libc::EINVAL
                    || errno == libc::ENODEV =>
            {
                Ok(None)
            }
            _ => Err(format!("ERR_INTERFACE_QUERY: SIOCGIFMEDIA {name}: {error}")),
        };
    }
    let active = unsafe { ptr::read_unaligned(ptr::addr_of!(request.ifm_active)) };
    let current = unsafe { ptr::read_unaligned(ptr::addr_of!(request.ifm_current)) };
    let media = if active != 0 { active } else { current };
    Ok(Some(media))
}

#[cfg(target_os = "macos")]
fn mac_kind(media: libc::c_int) -> &'static str {
    match media & IFM_NMASK {
        IFM_IEEE80211 => "wifi",
        IFM_ETHER => "ethernet",
        _ => "unknown",
    }
}

#[cfg(target_os = "macos")]
fn mac_classify(name: &str) -> Result<&'static str, String> {
    let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
    if fd < 0 {
        return Err(format!(
            "ERR_INTERFACE_QUERY: socket: {}",
            IoError::last_os_error()
        ));
    }
    let socket = Socket(fd);
    match mac_media_request(socket.0, name)? {
        Some(media) => Ok(mac_kind(media)),
        None => Ok("unknown"),
    }
}

#[cfg(target_os = "macos")]
struct IfNameIndex(*mut libc::if_nameindex);

#[cfg(target_os = "macos")]
impl Drop for IfNameIndex {
    fn drop(&mut self) {
        unsafe {
            libc::if_freenameindex(self.0);
        }
    }
}

#[cfg(target_os = "macos")]
fn mac_interfaces() -> Result<Vec<InterfaceInfo>, String> {
    let head = unsafe { libc::if_nameindex() };
    if head.is_null() {
        return Err(format!(
            "ERR_INTERFACE_QUERY: if_nameindex: {}",
            IoError::last_os_error()
        ));
    }
    let guard = IfNameIndex(head);
    let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
    if fd < 0 {
        return Err(format!(
            "ERR_INTERFACE_QUERY: socket: {}",
            IoError::last_os_error()
        ));
    }
    let socket = Socket(fd);
    let mut result = Vec::new();
    let mut index = 0usize;
    loop {
        let entry = unsafe { &*guard.0.add(index) };
        if entry.if_index == 0 || entry.if_name.is_null() {
            break;
        }
        index += 1;
        let name = unsafe { CStr::from_ptr(entry.if_name) }
            .to_str()
            .map_err(|_| "ERR_INTERFACE_QUERY: non-UTF-8 interface name".to_owned())?
            .to_owned();
        validate_if_name(&name)?;
        let kind = match mac_media_request(socket.0, &name)? {
            Some(media) => mac_kind(media),
            None => "unknown",
        };
        result.push(make_interface(name, kind));
    }
    Ok(result)
}

// endregion
// region: ICMP sockets (Linux ping sockets and macOS DGRAM ICMP sockets)

fn map_socket_error(error: IoError) -> String {
    match error.raw_os_error() {
        Some(errno) if errno == libc::EACCES || errno == libc::EPERM => {
            format!("ERR_NO_ICMP_PERMISSION: {error}")
        }
        Some(errno)
            if errno == libc::EAFNOSUPPORT
                || errno == libc::EPROTONOSUPPORT
                || errno == libc::ESOCKTNOSUPPORT =>
        {
            format!("ERR_ICMP_UNAVAILABLE: {error}")
        }
        _ => format!("ERR_ICMP_SOCKET: {error}"),
    }
}

fn open_icmp(v6: bool) -> Result<Socket, String> {
    let (domain, proto) = if v6 {
        (libc::AF_INET6, libc::IPPROTO_ICMPV6)
    } else {
        (libc::AF_INET, libc::IPPROTO_ICMP)
    };
    let fd = unsafe { libc::socket(domain, libc::SOCK_DGRAM, proto) };
    if fd < 0 {
        return Err(map_socket_error(IoError::last_os_error()));
    }
    Ok(Socket(fd))
}

fn dest_sockaddr(ip: IpAddr) -> (libc::sockaddr_storage, socklen_t) {
    unsafe {
        let mut storage: libc::sockaddr_storage = zeroed();
        match ip {
            IpAddr::V4(v4) => {
                let ptr = &mut storage as *mut _ as *mut libc::sockaddr_in;
                (*ptr).sin_family = libc::AF_INET as _;
                #[cfg(target_os = "macos")]
                {
                    (*ptr).sin_len = size_of::<libc::sockaddr_in>() as u8;
                }
                (*ptr).sin_port = 0;
                (*ptr).sin_addr = libc::in_addr {
                    s_addr: u32::from_ne_bytes(v4.octets()),
                };
                (storage, size_of::<libc::sockaddr_in>() as socklen_t)
            }
            IpAddr::V6(v6) => {
                let ptr = &mut storage as *mut _ as *mut libc::sockaddr_in6;
                (*ptr).sin6_family = libc::AF_INET6 as _;
                #[cfg(target_os = "macos")]
                {
                    (*ptr).sin6_len = size_of::<libc::sockaddr_in6>() as u8;
                }
                (*ptr).sin6_port = 0;
                (*ptr).sin6_flowinfo = 0;
                (*ptr).sin6_addr = libc::in6_addr {
                    s6_addr: v6.octets(),
                };
                (*ptr).sin6_scope_id = 0;
                (storage, size_of::<libc::sockaddr_in6>() as socklen_t)
            }
        }
    }
}

unsafe fn ip_from_storage(storage: &libc::sockaddr_storage, len: socklen_t) -> Option<IpAddr> {
    match storage.ss_family as c_int {
        libc::AF_INET if len as usize >= size_of::<libc::sockaddr_in>() => {
            let ptr = storage as *const _ as *const libc::sockaddr_in;
            let address = (*ptr).sin_addr.s_addr;
            Some(IpAddr::V4(Ipv4Addr::from(address.to_ne_bytes())))
        }
        libc::AF_INET6 if len as usize >= size_of::<libc::sockaddr_in6>() => {
            let ptr = storage as *const _ as *const libc::sockaddr_in6;
            Some(IpAddr::V6(Ipv6Addr::from((*ptr).sin6_addr.s6_addr)))
        }
        _ => None,
    }
}

fn checksum(data: &[u8]) -> u16 {
    let mut sum = 0u32;
    let mut index = 0;
    while index + 1 < data.len() {
        sum += u16::from_be_bytes([data[index], data[index + 1]]) as u32;
        index += 2;
    }
    if index < data.len() {
        sum += (data[index] as u32) << 8;
    }
    while sum >> 16 != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

fn build_echo(v6: bool, id: u16, sequence: u16) -> Vec<u8> {
    let mut packet = vec![0u8; 8 + PAYLOAD.len()];
    packet[0] = if v6 { 128 } else { 8 };
    packet[1] = 0;
    packet[4..6].copy_from_slice(&id.to_be_bytes());
    packet[6..8].copy_from_slice(&sequence.to_be_bytes());
    packet[8..].copy_from_slice(PAYLOAD);
    if !v6 {
        let sum = checksum(&packet);
        packet[2..4].copy_from_slice(&sum.to_be_bytes());
    }
    // ICMPv6 checksumming is performed by the kernel for DGRAM ping sockets
    // (Linux `ping_v6_sendmsg`, XNU `rip6_output`); no source address is
    // needed here to build a pseudo-header.
    packet
}

fn send_probe(
    fd: c_int,
    packet: &[u8],
    dest: &libc::sockaddr_storage,
    dest_len: socklen_t,
) -> Result<usize, String> {
    let sent = unsafe {
        libc::sendto(
            fd,
            packet.as_ptr() as *const c_void,
            packet.len(),
            0,
            dest as *const _ as *const libc::sockaddr,
            dest_len,
        )
    };
    if sent < 0 {
        let error = IoError::last_os_error();
        return match error.raw_os_error() {
            Some(errno) if errno == libc::EACCES || errno == libc::EPERM => {
                Err(format!("ERR_NO_ICMP_PERMISSION: {error}"))
            }
            Some(errno)
                if errno == libc::ENETUNREACH
                    || errno == libc::EHOSTUNREACH
                    || errno == libc::EHOSTDOWN
                    || errno == libc::ENETDOWN =>
            {
                // No route is a network result, not a missing capability.
                Ok(0)
            }
            _ => Err(format!("ERR_ICMP_SEND: {error}")),
        };
    }
    Ok(sent as usize)
}

/// Wait until `fd` is readable/error-ready or the timeout expires.
/// Returns `Ok(true)` when poll reported an event, `Ok(false)` on timeout.
fn poll_ready(fd: c_int, timeout: Duration) -> Result<bool, String> {
    let millis = if timeout.is_zero() {
        0
    } else {
        timeout.as_millis().min(i32::MAX as u128) as c_int
    };
    let mut entry = libc::pollfd {
        fd,
        events: libc::POLLIN | libc::POLLERR,
        revents: 0,
    };
    let rc = unsafe { libc::poll(&mut entry, 1, millis) };
    if rc < 0 {
        let error = IoError::last_os_error();
        if error.raw_os_error() == Some(libc::EINTR) {
            return Ok(false);
        }
        return Err(format!("ERR_ICMP_POLL: {error}"));
    }
    Ok(rc > 0)
}

#[derive(Debug)]
struct Response {
    target: bool,
    router: Option<IpAddr>,
    rtt_ms: f64,
    /// True when the response was a TTL-exceeded / unreachable ICMP error.
    #[allow(dead_code)]
    error_reply: bool,
}

/// Receive one datagram from the normal receive queue without blocking.
type ReceivedPacket = (Vec<u8>, Option<IpAddr>);

fn recv_normal_packet(fd: c_int) -> Result<Option<ReceivedPacket>, String> {
    let mut buffer = [0u8; 2048];
    let mut storage: libc::sockaddr_storage = unsafe { zeroed() };
    let mut length = size_of::<libc::sockaddr_storage>() as socklen_t;
    let received = unsafe {
        libc::recvfrom(
            fd,
            buffer.as_mut_ptr() as *mut c_void,
            buffer.len(),
            libc::MSG_DONTWAIT,
            &mut storage as *mut _ as *mut libc::sockaddr,
            &mut length,
        )
    };
    if received < 0 {
        let error = IoError::last_os_error();
        return match error.raw_os_error() {
            Some(errno)
                if errno == libc::EAGAIN
                    || errno == libc::EWOULDBLOCK
                    || errno == libc::EINTR
                    || errno == libc::EHOSTUNREACH
                    || errno == libc::ENETUNREACH
                    || errno == libc::EHOSTDOWN
                    || errno == libc::ENETDOWN
                    || errno == libc::ECONNREFUSED =>
            {
                Ok(None)
            }
            _ => Err(format!("ERR_ICMP_RECV: {error}")),
        };
    }
    let source = unsafe { ip_from_storage(&storage, length) };
    Ok(Some((buffer[..received as usize].to_vec(), source)))
}

/// Strip an IPv4/IPv6 header prepended to the ICMP payload when the OS does so.
fn icmp_payload(v6: bool, packet: &[u8]) -> Option<&[u8]> {
    if v6 {
        if packet.len() >= 40 && packet[0] >> 4 == 6 && packet[6] == 58 {
            return Some(&packet[40..]);
        }
        Some(packet)
    } else {
        if packet.len() >= 20 && packet[0] >> 4 == 4 {
            let header_len = (packet[0] & 0x0f) as usize * 4;
            if header_len < 20 || packet.len() < header_len {
                return None;
            }
            return Some(&packet[header_len..]);
        }
        Some(packet)
    }
}

/// Parse an outer ICMP response on the normal receive path (used directly on
/// macOS and as a fallback on Linux).
fn parse_normal_response(
    v6: bool,
    packet: &[u8],
    source: Option<IpAddr>,
    expected_seq: u16,
    sent: Instant,
) -> Option<Response> {
    let icmp = icmp_payload(v6, packet)?;
    if icmp.len() < 8 {
        return None;
    }
    let rtt_ms = sent.elapsed().as_secs_f64() * 1000.0;
    let sequence = u16::from_be_bytes([icmp[6], icmp[7]]);
    if v6 {
        match icmp[0] {
            129 => {
                if sequence != expected_seq {
                    return None;
                }
                Some(Response {
                    target: true,
                    router: source,
                    rtt_ms,
                    error_reply: false,
                })
            }
            3 | 1 => {
                // ICMPv6 error: 8-byte header then the original IPv6 packet.
                let original = icmp.get(8..)?;
                if original.len() < 40 + 8 {
                    return None;
                }
                if original[0] >> 4 != 6 || original[6] != 58 {
                    return None;
                }
                let original_icmp = &original[40..48];
                if original_icmp[0] != 128 {
                    return None;
                }
                let seq = u16::from_be_bytes([original_icmp[6], original_icmp[7]]);
                if seq != expected_seq {
                    return None;
                }
                Some(Response {
                    target: false,
                    router: source,
                    rtt_ms,
                    error_reply: true,
                })
            }
            _ => None,
        }
    } else {
        match icmp[0] {
            0 => {
                if sequence != expected_seq {
                    return None;
                }
                Some(Response {
                    target: true,
                    router: source,
                    rtt_ms,
                    error_reply: false,
                })
            }
            11 | 3 => {
                let original = icmp.get(8..)?;
                if original.len() < 20 || original[0] >> 4 != 4 {
                    return None;
                }
                let header_len = (original[0] & 0x0f) as usize * 4;
                if header_len < 20 || original.len() < header_len + 8 {
                    return None;
                }
                let original_icmp = &original[header_len..header_len + 8];
                if original_icmp[0] != 8 {
                    return None;
                }
                let seq = u16::from_be_bytes([original_icmp[6], original_icmp[7]]);
                if seq != expected_seq {
                    return None;
                }
                Some(Response {
                    target: false,
                    router: source,
                    rtt_ms,
                    error_reply: true,
                })
            }
            _ => None,
        }
    }
}

/// The source address of an outer IPv4/IPv6 packet, for platforms where the
/// socket address was not populated.
fn source_from_packet(v6: bool, packet: &[u8]) -> Option<IpAddr> {
    if packet.is_empty() {
        return None;
    }
    if v6 {
        if packet.len() >= 40 && packet[0] >> 4 == 6 {
            let mut bytes = [0u8; 16];
            bytes.copy_from_slice(&packet[8..24]);
            return Some(IpAddr::V6(Ipv6Addr::from(bytes)));
        }
        None
    } else if packet.len() >= 20 && packet[0] >> 4 == 4 {
        let mut bytes = [0u8; 4];
        bytes.copy_from_slice(&packet[12..16]);
        Some(IpAddr::V4(Ipv4Addr::from(bytes)))
    } else {
        None
    }
}

fn send_and_wait_ping(
    socket: &Socket,
    dest: &libc::sockaddr_storage,
    dest_len: socklen_t,
    v6: bool,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Option<f64>, String> {
    let sequence = 1u16;
    let id = (std::process::id() & 0xffff) as u16;
    let packet = build_echo(v6, id, sequence);
    let sent = Instant::now();
    let sent_len = send_probe(socket.0, &packet, dest, dest_len)?;
    if sent_len == 0 {
        // No route to the destination.
        return Ok(None);
    }
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("ERR_ABORTED: operation aborted".to_owned());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(None);
        }
        // Poll in short slices so an AbortSignal can end the probe promptly.
        let wait = remaining.min(Duration::from_millis(50));
        if !poll_ready(socket.0, wait)? {
            continue;
        }
        let mut received_any = false;
        while let Some((packet, source)) = recv_normal_packet(socket.0)? {
            received_any = true;
            let source = source.or_else(|| source_from_packet(v6, &packet));
            if let Some(response) = parse_normal_response(v6, &packet, source, sequence, sent) {
                // An echo reply is the only successful ping result; an ICMP
                // error (unreachable, TTL expired) is not a reply.
                if response.target {
                    return Ok(Some(response.rtt_ms));
                }
            }
        }
        if received_any {
            // Drain everything before polling again.
            continue;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

pub fn ping(address: IpAddr, timeout_ms: u64, cancel: &AtomicBool) -> Result<Option<f64>, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("ERR_ABORTED: operation aborted".to_owned());
    }
    let v6 = address.is_ipv6();
    let socket = open_icmp(v6)?;
    let (dest, dest_len) = dest_sockaddr(address);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    send_and_wait_ping(&socket, &dest, dest_len, v6, deadline, cancel)
}

// endregion
// region: Linux error queue support

#[cfg(target_os = "linux")]
unsafe fn parse_raw_sockaddr(ptr: *const u8, len: usize, v6: bool) -> Option<IpAddr> {
    if len < 2 {
        return None;
    }
    let family = ptr::read_unaligned(ptr as *const u16) as c_int;
    if v6 {
        if family != libc::AF_INET6 || len < 24 {
            return None;
        }
        let mut bytes = [0u8; 16];
        ptr::copy_nonoverlapping(ptr.add(8), bytes.as_mut_ptr(), 16);
        Some(IpAddr::V6(Ipv6Addr::from(bytes)))
    } else {
        if family != libc::AF_INET || len < 8 {
            return None;
        }
        let mut bytes = [0u8; 4];
        ptr::copy_nonoverlapping(ptr.add(4), bytes.as_mut_ptr(), 4);
        Some(IpAddr::V4(Ipv4Addr::from(bytes)))
    }
}

#[cfg(target_os = "linux")]
fn read_errqueue_match(
    fd: c_int,
    v6: bool,
    expected_seq: u16,
    sent: Instant,
) -> Result<Option<Response>, String> {
    loop {
        let mut payload = [0u8; 2048];
        let mut control = [0u64; 64];
        let mut storage: libc::sockaddr_storage = unsafe { zeroed() };
        let mut iov = libc::iovec {
            iov_base: payload.as_mut_ptr() as *mut c_void,
            iov_len: payload.len(),
        };
        let mut message: libc::msghdr = unsafe { zeroed() };
        message.msg_name = &mut storage as *mut _ as *mut c_void;
        message.msg_namelen = size_of::<libc::sockaddr_storage>() as _;
        message.msg_iov = &mut iov;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr() as *mut c_void;
        message.msg_controllen = size_of::<[u64; 64]>();
        let received =
            unsafe { libc::recvmsg(fd, &mut message, libc::MSG_ERRQUEUE | libc::MSG_DONTWAIT) };
        if received < 0 {
            let error = IoError::last_os_error();
            return match error.raw_os_error() {
                Some(errno)
                    if errno == libc::EAGAIN
                        || errno == libc::EWOULDBLOCK
                        || errno == libc::EINTR =>
                {
                    Ok(None)
                }
                _ => Err(format!("ERR_ICMP_RECV: error queue: {error}")),
            };
        }
        let length = received as usize;
        if length < 8 {
            continue;
        }
        let original_type = payload[0];
        let sequence = u16::from_be_bytes([payload[6], payload[7]]);
        if sequence != expected_seq {
            continue;
        }
        let required_type = if v6 { 128 } else { 8 };
        if original_type != required_type {
            continue;
        }
        let controllen = (message.msg_controllen as usize).min(size_of::<[u64; 64]>());
        let base = control.as_ptr() as *const u8;
        let header_size = size_of::<libc::cmsghdr>();
        let mut offset = 0usize;
        while offset + header_size <= controllen {
            let header = unsafe { ptr::read_unaligned(base.add(offset) as *const libc::cmsghdr) };
            let cmsg_len = header.cmsg_len as usize;
            if cmsg_len < header_size || offset + cmsg_len > controllen {
                break;
            }
            let data = unsafe { base.add(offset + header_size) };
            let data_len = cmsg_len - header_size;
            let expected_level = if v6 { libc::SOL_IPV6 } else { libc::SOL_IP };
            let expected_type = if v6 {
                libc::IPV6_RECVERR
            } else {
                libc::IP_RECVERR
            };
            if header.cmsg_level == expected_level
                && header.cmsg_type == expected_type
                && data_len >= size_of::<libc::sock_extended_err>()
            {
                let extended =
                    unsafe { ptr::read_unaligned(data as *const libc::sock_extended_err) };
                let origin_ok = if v6 {
                    extended.ee_origin == libc::SO_EE_ORIGIN_ICMP6
                        && (extended.ee_type == 3 || extended.ee_type == 1)
                } else {
                    extended.ee_origin == libc::SO_EE_ORIGIN_ICMP
                        && (extended.ee_type == 11 || extended.ee_type == 3)
                };
                if origin_ok {
                    let sockaddr_offset = size_of::<libc::sock_extended_err>();
                    if data_len > sockaddr_offset {
                        let sockaddr_len = data_len - sockaddr_offset;
                        let router = unsafe {
                            parse_raw_sockaddr(data.add(sockaddr_offset), sockaddr_len, v6)
                        };
                        if let Some(router) = router {
                            return Ok(Some(Response {
                                target: false,
                                router: Some(router),
                                rtt_ms: sent.elapsed().as_secs_f64() * 1000.0,
                                error_reply: true,
                            }));
                        }
                    }
                }
            }
            let align = size_of::<usize>();
            let aligned = (cmsg_len + align - 1) & !(align - 1);
            if aligned == 0 {
                break;
            }
            offset += aligned;
        }
    }
}

fn read_normal_match(
    fd: c_int,
    v6: bool,
    expected_seq: u16,
    sent: Instant,
) -> Result<Option<Response>, String> {
    loop {
        match recv_normal_packet(fd)? {
            None => return Ok(None),
            Some((packet, source)) => {
                let source = source.or_else(|| source_from_packet(v6, &packet));
                if let Some(response) =
                    parse_normal_response(v6, &packet, source, expected_seq, sent)
                {
                    return Ok(Some(response));
                }
            }
        }
    }
}

fn drain_trace_responses(
    socket: &Socket,
    v6: bool,
    expected_seq: u16,
    sent: Instant,
) -> Result<Option<Response>, String> {
    #[cfg(target_os = "linux")]
    {
        if let Some(response) = read_errqueue_match(socket.0, v6, expected_seq, sent)? {
            return Ok(Some(response));
        }
    }
    read_normal_match(socket.0, v6, expected_seq, sent)
}

fn set_hop_limit(socket: &Socket, v6: bool, ttl: u8) -> Result<(), String> {
    let value = ttl as c_int;
    let (level, option) = if v6 {
        (libc::IPPROTO_IPV6, libc::IPV6_UNICAST_HOPS)
    } else {
        (libc::IPPROTO_IP, libc::IP_TTL)
    };
    let rc = unsafe {
        libc::setsockopt(
            socket.0,
            level,
            option,
            &value as *const c_int as *const c_void,
            size_of::<c_int>() as socklen_t,
        )
    };
    if rc < 0 {
        return Err(format!(
            "ERR_ICMP_SOCKET: set hop limit: {}",
            IoError::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn enable_error_queue(socket: &Socket, v6: bool) -> Result<(), String> {
    let value: c_int = 1;
    let (level, option) = if v6 {
        (libc::SOL_IPV6, libc::IPV6_RECVERR)
    } else {
        (libc::SOL_IP, libc::IP_RECVERR)
    };
    let rc = unsafe {
        libc::setsockopt(
            socket.0,
            level,
            option,
            &value as *const c_int as *const c_void,
            size_of::<c_int>() as socklen_t,
        )
    };
    if rc < 0 {
        return Err(format!(
            "ERR_ICMP_SOCKET: enable error queue: {}",
            IoError::last_os_error()
        ));
    }
    Ok(())
}

pub fn trace(
    address: IpAddr,
    max_hops: u8,
    timeout_ms: u64,
    cancel: &AtomicBool,
) -> Result<Vec<Hop>, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("ERR_ABORTED: operation aborted".to_owned());
    }
    let v6 = address.is_ipv6();
    let socket = open_icmp(v6)?;
    #[cfg(target_os = "linux")]
    enable_error_queue(&socket, v6)?;
    let (dest, dest_len) = dest_sockaddr(address);
    let id = (std::process::id() & 0xffff) as u16;
    let mut hops = Vec::new();
    for ttl in 1..=max_hops {
        if cancel.load(Ordering::Relaxed) {
            return Err("ERR_ABORTED: operation aborted".to_owned());
        }
        set_hop_limit(&socket, v6, ttl)?;
        let sequence = ttl as u16;
        let packet = build_echo(v6, id, sequence);
        let sent = Instant::now();
        let sent_len = send_probe(socket.0, &packet, &dest, dest_len)?;
        if sent_len == 0 {
            hops.push(Hop {
                ttl,
                router: None,
                rtt_ms: None,
                timed_out: true,
                target: false,
            });
            continue;
        }
        let deadline = sent + Duration::from_millis(timeout_ms);
        let mut response = None;
        while Instant::now() < deadline {
            if cancel.load(Ordering::Relaxed) {
                return Err("ERR_ABORTED: operation aborted".to_owned());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let wait = remaining.min(Duration::from_millis(50));
            if !poll_ready(socket.0, wait)? {
                continue;
            }
            match drain_trace_responses(&socket, v6, sequence, sent)? {
                Some(found) => {
                    response = Some(found);
                    break;
                }
                None => {
                    // A packet was consumed but did not match this hop.
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        }
        let hop = match response {
            Some(found) => Hop {
                ttl,
                router: found.router,
                rtt_ms: Some(found.rtt_ms),
                timed_out: false,
                target: found.target,
            },
            None => Hop {
                ttl,
                router: None,
                rtt_ms: None,
                timed_out: true,
                target: false,
            },
        };
        let reached_target = hop.target;
        hops.push(hop);
        if reached_target {
            break;
        }
    }
    Ok(hops)
}

// endregion
