//! Windows implementation: IP Helper ICMP API and adapter link types.
//!
//! IPv4 uses `IcmpSendEcho` (synchronous), IPv6 uses `Icmp6SendEcho2`
//! (synchronous, no event/APC). Adapter classification uses
//! `GetAdaptersAddresses` and the NDIS `IfType`.

use std::mem::{size_of, zeroed};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

use windows::Win32::Foundation::{GetLastError, ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS, HANDLE};
use windows::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, Icmp6CreateFile, Icmp6SendEcho2, IcmpCloseHandle, IcmpCreateFile,
    IcmpSendEcho, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
    GAA_FLAG_SKIP_UNICAST, ICMPV6_ECHO_REPLY_LH, ICMP_ECHO_REPLY32, IF_TYPE_ETHERNET_CSMACD,
    IF_TYPE_IEEE80211, IP_ADAPTER_ADDRESSES_LH, IP_DEST_HOST_UNREACHABLE, IP_DEST_NET_UNREACHABLE,
    IP_DEST_PORT_UNREACHABLE, IP_DEST_PROT_UNREACHABLE, IP_DEST_UNREACHABLE, IP_OPTION_INFORMATION,
    IP_OPTION_INFORMATION32, IP_REQ_TIMED_OUT, IP_SUCCESS, IP_TTL_EXPIRED_REASSEM,
    IP_TTL_EXPIRED_TRANSIT,
};
use windows::Win32::Networking::WinSock::{
    AF_INET6, AF_UNSPEC, IN6_ADDR, IN6_ADDR_0, SOCKADDR_IN6, SOCKADDR_IN6_0,
};

use crate::types::{Hop, InterfaceInfo, InterfaceKind};

const PAYLOAD: &[u8] = b"orpheus-probe";

// region: Helpers

fn last_error() -> u32 {
    unsafe { GetLastError().0 }
}

fn error_code(error: &windows::core::Error) -> u32 {
    let hr = error.code().0 as u32;
    if hr & 0xffff_0000 == 0x8007_0000 {
        hr & 0xffff
    } else {
        hr
    }
}

fn is_timed_out(code: u32) -> bool {
    code == IP_REQ_TIMED_OUT
}

fn is_ttl_expired(code: u32) -> bool {
    code == IP_TTL_EXPIRED_TRANSIT || code == IP_TTL_EXPIRED_REASSEM
}

fn is_unreachable(code: u32) -> bool {
    code == IP_DEST_NET_UNREACHABLE
        || code == IP_DEST_HOST_UNREACHABLE
        || code == IP_DEST_PROT_UNREACHABLE
        || code == IP_DEST_PORT_UNREACHABLE
        || code == IP_DEST_UNREACHABLE
}

fn is_network_status(code: u32) -> bool {
    code == IP_SUCCESS || is_timed_out(code) || is_ttl_expired(code) || is_unreachable(code)
}

struct IcmpHandle(HANDLE);

impl Drop for IcmpHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = IcmpCloseHandle(self.0);
        }
    }
}

fn create_v4_handle() -> Result<IcmpHandle, String> {
    unsafe {
        IcmpCreateFile().map(IcmpHandle).map_err(|error| {
            if error_code(&error) == 5 {
                format!(
                    "ERR_NO_ICMP_PERMISSION: IcmpCreateFile: {}",
                    error.message()
                )
            } else {
                format!("ERR_ICMP_UNAVAILABLE: IcmpCreateFile: {}", error.message())
            }
        })
    }
}

fn create_v6_handle() -> Result<IcmpHandle, String> {
    unsafe {
        Icmp6CreateFile().map(IcmpHandle).map_err(|error| {
            if error_code(&error) == 5 {
                format!(
                    "ERR_NO_ICMP_PERMISSION: Icmp6CreateFile: {}",
                    error.message()
                )
            } else {
                format!("ERR_ICMP_UNAVAILABLE: Icmp6CreateFile: {}", error.message())
            }
        })
    }
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
type OptionInfo = IP_OPTION_INFORMATION32;
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
type OptionInfo = IP_OPTION_INFORMATION;

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
type EchoReply = ICMP_ECHO_REPLY32;
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
type EchoReply = ICMP_ECHO_REPLY;

fn make_option(ttl: u8) -> OptionInfo {
    let mut options: OptionInfo = unsafe { zeroed() };
    options.Ttl = ttl;
    options
}

/// Reply buffer large enough for one ICMP reply, our request payload, the
/// extra headroom the API documentation asks for, an `IO_STATUS_BLOCK`, and a
/// full quote of the packet an ICMP error may carry. A buffer too small for the
/// quote turns an answering router into `IP_BUF_TOO_SMALL` (11001).
fn reply_buffer<T>(payload_len: usize) -> Vec<u64> {
    let bytes = size_of::<T>() + payload_len + 8 + size_of::<usize>() * 2 + 1280;
    vec![0u64; bytes.div_ceil(8)]
}

fn v4_u32(ip: Ipv4Addr) -> u32 {
    u32::from_ne_bytes(ip.octets())
}

fn from_v4_u32(value: u32) -> IpAddr {
    IpAddr::V4(Ipv4Addr::from(value.to_ne_bytes()))
}

fn v6_sockaddr(ip: Ipv6Addr) -> SOCKADDR_IN6 {
    SOCKADDR_IN6 {
        sin6_family: AF_INET6,
        sin6_port: 0,
        sin6_flowinfo: 0,
        sin6_addr: IN6_ADDR {
            u: IN6_ADDR_0 { Byte: ip.octets() },
        },
        Anonymous: SOCKADDR_IN6_0 { sin6_scope_id: 0 },
    }
}

fn from_v6_words(words: [u16; 8]) -> IpAddr {
    // `sin6_addr` is eight 16-bit words stored in network byte order in
    // memory; reading them as native `u16`s and writing back with
    // `to_ne_bytes` restores the exact octets on every endianness.
    let mut octets = [0u8; 16];
    for (index, word) in words.iter().enumerate() {
        octets[index * 2..index * 2 + 2].copy_from_slice(&word.to_ne_bytes());
    }
    IpAddr::V6(Ipv6Addr::from(octets))
}

fn from_v6_address(address: &[u16; 8]) -> Option<IpAddr> {
    if address.iter().all(|word| *word == 0) {
        None
    } else {
        Some(from_v6_words(*address))
    }
}

fn ip_prefix(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => format!("ERR_ICMP_SEND({})", v4),
        IpAddr::V6(v6) => format!("ERR_ICMP_SEND({})", v6),
    }
}

// endregion
// region: Interface classification via GetAdaptersAddresses

struct AdapterInfo {
    friendly_name: String,
    adapter_name: String,
    if_type: u32,
}

fn adapter_kind(if_type: u32) -> &'static str {
    if if_type == IF_TYPE_IEEE80211 {
        "wifi"
    } else if if_type == IF_TYPE_ETHERNET_CSMACD {
        "ethernet"
    } else {
        "unknown"
    }
}

fn enumerate_adapters() -> Result<Vec<AdapterInfo>, String> {
    let flags = GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER
        | GAA_FLAG_SKIP_UNICAST;
    let family = AF_UNSPEC.0 as u32;

    let mut size = 0u32;
    let first = unsafe { GetAdaptersAddresses(family, flags, None, None, &mut size as *mut u32) };
    if first == ERROR_SUCCESS.0 {
        if size == 0 {
            return Ok(Vec::new());
        }
    } else if first != ERROR_BUFFER_OVERFLOW.0 {
        return Err(format!(
            "ERR_INTERFACE_QUERY: GetAdaptersAddresses size query failed: {first}"
        ));
    }
    if size == 0 {
        return Ok(Vec::new());
    }

    let mut buffer: Vec<u64> = vec![0u64; (size as usize).div_ceil(8)];
    let mut attempts = 0;
    loop {
        attempts += 1;
        let buffer_bytes = (buffer.len() * 8) as u32;
        size = buffer_bytes;
        let rc = unsafe {
            GetAdaptersAddresses(
                family,
                flags,
                None,
                Some(buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                &mut size as *mut u32,
            )
        };
        if rc == ERROR_SUCCESS.0 {
            break;
        }
        if rc == ERROR_BUFFER_OVERFLOW.0 && attempts < 4 {
            let needed = (size as usize).div_ceil(8);
            if needed > buffer.len() {
                buffer = vec![0u64; needed];
                continue;
            }
        }
        return Err(format!(
            "ERR_INTERFACE_QUERY: GetAdaptersAddresses failed: {rc}"
        ));
    }

    let mut adapters = Vec::new();
    let mut current = buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !current.is_null() {
        let adapter = unsafe { &*current };
        let adapter_name = if adapter.AdapterName.is_null() {
            String::new()
        } else {
            unsafe { adapter.AdapterName.to_string() }
                .map_err(|error| format!("ERR_INTERFACE_QUERY: adapter name: {error}"))?
        };
        let friendly_name = if adapter.FriendlyName.is_null() {
            String::new()
        } else {
            unsafe { adapter.FriendlyName.to_string() }
                .map_err(|error| format!("ERR_INTERFACE_QUERY: adapter friendly name: {error}"))?
        };
        if !friendly_name.is_empty() || !adapter_name.is_empty() {
            adapters.push(AdapterInfo {
                friendly_name,
                adapter_name,
                if_type: adapter.IfType,
            });
        }
        current = adapter.Next;
    }
    Ok(adapters)
}

pub fn classify(name: &str) -> Result<&'static str, String> {
    if name.is_empty() {
        return Err("ERR_INTERFACE_QUERY: empty interface name".to_owned());
    }
    let adapters = enumerate_adapters()?;
    for adapter in &adapters {
        if adapter.friendly_name == name || adapter.adapter_name == name {
            return Ok(adapter_kind(adapter.if_type));
        }
    }
    Err(format!("ERR_INTERFACE_QUERY: no such interface: {name}"))
}

pub fn interfaces() -> Result<Vec<InterfaceInfo>, String> {
    let adapters = enumerate_adapters()?;
    let mut result = Vec::new();
    for adapter in adapters {
        let name = if adapter.friendly_name.is_empty() {
            adapter.adapter_name.clone()
        } else {
            adapter.friendly_name.clone()
        };
        result.push(InterfaceInfo {
            name,
            kind: InterfaceKind::from_wire(adapter_kind(adapter.if_type))
                .expect("native interface kind"),
            if_type: Some(adapter.if_type),
            adapter_name: if adapter.adapter_name.is_empty() {
                None
            } else {
                Some(adapter.adapter_name)
            },
        });
    }
    Ok(result)
}

// endregion
// region: IPv4 ping / traceroute

fn send_echo_v4(
    handle: &IcmpHandle,
    destination: Ipv4Addr,
    ttl: u8,
    timeout_ms: u32,
    buffer: &mut [u64],
) -> Result<(u32, u32, u32, u32), String> {
    let options = make_option(ttl);
    let payload = PAYLOAD;
    let replies = unsafe {
        IcmpSendEcho(
            handle.0,
            v4_u32(destination),
            payload.as_ptr() as *const core::ffi::c_void,
            payload.len() as u16,
            Some(&options as *const OptionInfo as *const IP_OPTION_INFORMATION),
            buffer.as_mut_ptr() as *mut core::ffi::c_void,
            (buffer.len() * 8) as u32,
            timeout_ms,
        )
    };
    if replies > 0 {
        let reply = unsafe { ptr::read_unaligned(buffer.as_ptr() as *const EchoReply) };
        Ok((replies, reply.Address, reply.Status, reply.RoundTripTime))
    } else {
        let mut error = last_error();
        let reply = unsafe { ptr::read_unaligned(buffer.as_ptr() as *const EchoReply) };
        // Only trust the reply buffer when the ICMP status agrees with the
        // error code; otherwise it is our own zeroed buffer.
        if reply.Status == error && is_network_status(error) {
            Ok((0, reply.Address, reply.Status, reply.RoundTripTime))
        } else {
            if error == IP_SUCCESS {
                error = IP_REQ_TIMED_OUT;
            }
            Ok((0, 0, error, 0))
        }
    }
}

pub fn ping_v4(address: Ipv4Addr, timeout_ms: u64) -> Result<Option<f64>, String> {
    let handle = create_v4_handle()?;
    let mut buffer = reply_buffer::<EchoReply>(PAYLOAD.len());
    let (replies, _address, status, rtt) =
        send_echo_v4(&handle, address, 128, timeout_ms as u32, &mut buffer)?;
    if status == IP_SUCCESS && replies > 0 {
        return Ok(Some(rtt as f64));
    }
    if is_network_status(status) {
        return Ok(None);
    }
    Err(format!(
        "ERR_ICMP_PING: IcmpSendEcho {} failed with status {status}",
        ip_prefix(IpAddr::V4(address))
    ))
}

// endregion
// region: IPv6 ping / traceroute

struct EchoReply6 {
    status: u32,
    round_trip_time: u32,
    address: Option<IpAddr>,
}

fn send_echo_v6(
    handle: &IcmpHandle,
    destination: Ipv6Addr,
    ttl: u8,
    timeout_ms: u32,
    buffer: &mut [u64],
) -> Result<(u32, EchoReply6), String> {
    let options = make_option(ttl);
    let source = v6_sockaddr(Ipv6Addr::UNSPECIFIED);
    let dest = v6_sockaddr(destination);
    let payload = PAYLOAD;
    let replies = unsafe {
        Icmp6SendEcho2(
            handle.0,
            None,
            None,
            None,
            &source as *const SOCKADDR_IN6,
            &dest as *const SOCKADDR_IN6,
            payload.as_ptr() as *const core::ffi::c_void,
            payload.len() as u16,
            Some(&options as *const OptionInfo as *const IP_OPTION_INFORMATION),
            buffer.as_mut_ptr() as *mut core::ffi::c_void,
            (buffer.len() * 8) as u32,
            timeout_ms,
        )
    };
    let reply = unsafe { ptr::read_unaligned(buffer.as_ptr() as *const ICMPV6_ECHO_REPLY_LH) };
    // `Address` is a packed struct; copy the words out instead of forming a
    // reference to a potentially unaligned field.
    let words: [u16; 8] = unsafe { ptr::read_unaligned(ptr::addr_of!(reply.Address.sin6_addr)) };
    if replies > 0 {
        Ok((
            replies,
            EchoReply6 {
                status: reply.Status,
                round_trip_time: reply.RoundTripTime,
                address: from_v6_address(&words),
            },
        ))
    } else {
        let mut error = last_error();
        if reply.Status == error && is_network_status(error) {
            Ok((
                0,
                EchoReply6 {
                    status: reply.Status,
                    round_trip_time: reply.RoundTripTime,
                    address: from_v6_address(&words),
                },
            ))
        } else {
            if error == IP_SUCCESS {
                error = IP_REQ_TIMED_OUT;
            }
            Ok((
                0,
                EchoReply6 {
                    status: error,
                    round_trip_time: 0,
                    address: None,
                },
            ))
        }
    }
}

pub fn ping_v6(address: Ipv6Addr, timeout_ms: u64) -> Result<Option<f64>, String> {
    let handle = create_v6_handle()?;
    let mut buffer = reply_buffer::<ICMPV6_ECHO_REPLY_LH>(PAYLOAD.len());
    let (replies, reply) = send_echo_v6(&handle, address, 128, timeout_ms as u32, &mut buffer)?;
    if reply.status == IP_SUCCESS && replies > 0 {
        return Ok(Some(reply.round_trip_time as f64));
    }
    if is_network_status(reply.status) {
        return Ok(None);
    }
    Err(format!(
        "ERR_ICMP_PING: Icmp6SendEcho2 {} failed with status {}",
        ip_prefix(IpAddr::V6(address)),
        reply.status
    ))
}

// endregion
// region: Traceroute

pub fn trace_v4(
    address: Ipv4Addr,
    max_hops: u8,
    timeout_ms: u64,
    cancel: &AtomicBool,
) -> Result<Vec<Hop>, String> {
    let handle = create_v4_handle()?;
    let mut buffer = reply_buffer::<EchoReply>(PAYLOAD.len());
    let mut hops = Vec::new();
    for ttl in 1..=max_hops {
        if cancel.load(Ordering::Relaxed) {
            return Err("ERR_ABORTED: operation aborted".to_owned());
        }
        let (replies, reply_address, status, rtt) =
            send_echo_v4(&handle, address, ttl, timeout_ms as u32, &mut buffer)?;
        let timed_out = is_timed_out(status) || (!is_network_status(status));
        let target = status == IP_SUCCESS && replies > 0;
        let router = if status == IP_SUCCESS || is_ttl_expired(status) || is_unreachable(status) {
            if reply_address != 0 {
                Some(from_v4_u32(reply_address))
            } else {
                None
            }
        } else {
            None
        };
        let rtt_ms = if status == IP_SUCCESS || is_ttl_expired(status) || is_unreachable(status) {
            Some(rtt as f64)
        } else {
            None
        };
        let hop = Hop {
            ttl,
            router,
            rtt_ms,
            timed_out: timed_out && !target,
            target,
        };
        let reached = hop.target;
        hops.push(hop);
        if reached {
            break;
        }
        if !is_network_status(status) {
            return Err(format!(
                "ERR_ICMP_TRACE: IcmpSendEcho hop {ttl} failed with status {status}"
            ));
        }
    }
    Ok(hops)
}

pub fn trace_v6(
    address: Ipv6Addr,
    max_hops: u8,
    timeout_ms: u64,
    cancel: &AtomicBool,
) -> Result<Vec<Hop>, String> {
    let handle = create_v6_handle()?;
    let mut buffer = reply_buffer::<ICMPV6_ECHO_REPLY_LH>(PAYLOAD.len());
    let mut hops = Vec::new();
    for ttl in 1..=max_hops {
        if cancel.load(Ordering::Relaxed) {
            return Err("ERR_ABORTED: operation aborted".to_owned());
        }
        let (replies, reply) = send_echo_v6(&handle, address, ttl, timeout_ms as u32, &mut buffer)?;
        let status = reply.status;
        let target = status == IP_SUCCESS && replies > 0;
        let timed_out = is_timed_out(status);
        let responded = status == IP_SUCCESS || is_ttl_expired(status) || is_unreachable(status);
        let hop = Hop {
            ttl,
            router: if responded { reply.address } else { None },
            rtt_ms: if responded {
                Some(reply.round_trip_time as f64)
            } else {
                None
            },
            timed_out: timed_out && !target,
            target,
        };
        let reached = hop.target;
        hops.push(hop);
        if reached {
            break;
        }
        if !is_network_status(status) {
            return Err(format!(
                "ERR_ICMP_TRACE: Icmp6SendEcho2 hop {ttl} failed with status {status}"
            ));
        }
    }
    Ok(hops)
}

// endregion
// region: Entry points

pub fn ping(address: IpAddr, timeout_ms: u64, cancel: &AtomicBool) -> Result<Option<f64>, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("ERR_ABORTED: operation aborted".to_owned());
    }
    let result = match address {
        IpAddr::V4(v4) => ping_v4(v4, timeout_ms),
        IpAddr::V6(v6) => ping_v6(v6, timeout_ms),
    };
    // A synchronous IP Helper call cannot be interrupted mid-wait; once it
    // returns, report cancellation instead of a misleading probe result.
    if cancel.load(Ordering::Relaxed) {
        return Err("ERR_ABORTED: operation aborted".to_owned());
    }
    result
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
    let result = match address {
        IpAddr::V4(v4) => trace_v4(v4, max_hops, timeout_ms, cancel),
        IpAddr::V6(v6) => trace_v6(v6, max_hops, timeout_ms, cancel),
    };
    if cancel.load(Ordering::Relaxed) {
        return Err("ERR_ABORTED: operation aborted".to_owned());
    }
    result
}

// endregion
