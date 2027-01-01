//! Shared types for the network diagnostic module.

/// Operating-system interface link kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterfaceKind {
    Wifi,
    Ethernet,
    Unknown,
}

impl InterfaceKind {
    pub fn from_wire(value: &str) -> Option<Self> {
        match value {
            "wifi" => Some(InterfaceKind::Wifi),
            "ethernet" => Some(InterfaceKind::Ethernet),
            "unknown" => Some(InterfaceKind::Unknown),
            _ => None,
        }
    }
}

/// One OS interface and its native link type.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct InterfaceInfo {
    /// Name as Node's `os.networkInterfaces()` reports it on this platform.
    pub name: String,
    /// Native link kind.
    pub kind: InterfaceKind,
    /// OS link type (Windows `IfType`), when the platform exposes one.
    pub if_type: Option<u32>,
    /// Alternate adapter name (Windows device name), when available.
    pub adapter_name: Option<String>,
}

/// One traceroute hop.
#[derive(Debug, Clone)]
pub struct Hop {
    pub ttl: u8,
    pub router: Option<std::net::IpAddr>,
    pub rtt_ms: Option<f64>,
    pub timed_out: bool,
    /// True for the hop that delivered the target's ICMP echo reply.
    pub target: bool,
}
