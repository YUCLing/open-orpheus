#![deny(clippy::all)]

use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::{
    AbortSignal, AsyncTask, Error, FromNapiValue, JsObjectValue, JsValue, Result, ValueType,
};
use napi::{Env, Task, Unknown};
use napi_derive::napi;

mod types;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod win;

#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use win as platform;

use types::InterfaceInfo;

/// Native link type of a network interface.
#[napi(string_enum = "lowercase")]
pub enum InterfaceKind {
    Wifi,
    Ethernet,
    Unknown,
}

impl From<types::InterfaceKind> for InterfaceKind {
    fn from(kind: types::InterfaceKind) -> Self {
        match kind {
            types::InterfaceKind::Wifi => InterfaceKind::Wifi,
            types::InterfaceKind::Ethernet => InterfaceKind::Ethernet,
            types::InterfaceKind::Unknown => InterfaceKind::Unknown,
        }
    }
}

/// One traced hop.
#[napi(object)]
pub struct Hop {
    pub ttl: u8,
    /// Router that answered this hop. Omitted when the hop timed out.
    pub router: Option<String>,
    /// Round-trip time in milliseconds. Omitted when there was no reply.
    pub rtt_ms: Option<f64>,
    pub timed_out: bool,
    /// The hop reached the destination (ICMP Echo Reply).
    pub target: bool,
}

fn address_error(address: &str) -> Error {
    Error::new(
        napi::Status::InvalidArg,
        format!("ERR_ADDRESS_INVALID: invalid IP address (hostnames are not accepted): {address}"),
    )
}

fn parse_address(address: &str) -> Result<IpAddr> {
    address
        .parse::<IpAddr>()
        .map_err(|_| address_error(address))
}

fn wire_error(error: String) -> Error {
    Error::new(napi::Status::GenericFailure, error)
}

fn check_limits(max_hops: u8, timeout_ms: u32) -> Result<()> {
    if max_hops == 0 || max_hops > 64 {
        return Err(Error::new(
            napi::Status::InvalidArg,
            "ERR_INVALID_ARG: maxHops must be between 1 and 64",
        ));
    }
    if timeout_ms == 0 || timeout_ms > 60_000 {
        return Err(Error::new(
            napi::Status::InvalidArg,
            "ERR_INVALID_ARG: timeoutMs must be between 1 and 60000",
        ));
    }
    Ok(())
}

fn validate_ping(timeout_ms: u32) -> Result<()> {
    check_limits(1, timeout_ms)
}

fn prepare_signal(
    env: &Env,
    signal: Option<Unknown<'_>>,
) -> (Option<AbortSignal>, Arc<AtomicBool>, Option<String>) {
    let cancel = Arc::new(AtomicBool::new(false));
    let Some(value) = signal else {
        return (None, cancel, None);
    };
    if !matches!(value.get_type(), Ok(ValueType::Object)) {
        return (
            None,
            cancel,
            Some("ERR_INVALID_ARG: signal must be an AbortSignal".to_owned()),
        );
    }
    let object = match value.coerce_to_object() {
        Ok(object) => object,
        Err(error) => return (None, cancel, Some(error.reason)),
    };
    let is_event_target = matches!(
        object.get::<Unknown>("addEventListener"),
        Ok(Some(v)) if matches!(v.get_type(), Ok(ValueType::Function))
    );
    let has_aborted = matches!(object.has_named_property("aborted"), Ok(true));
    if !is_event_target || !has_aborted {
        return (
            None,
            cancel,
            Some("ERR_INVALID_ARG: signal must be an AbortSignal".to_owned()),
        );
    }
    let aborted = match object.get::<bool>("aborted") {
        Ok(Some(aborted)) => aborted,
        _ => false,
    };
    if aborted {
        // napi's AbortSignal only fires callbacks for a live signal, so a
        // pre-aborted signal has to be observed here. Starting the task with
        // the flag already set makes the returned promise reject promptly.
        cancel.store(true, Ordering::Relaxed);
        return (None, cancel, None);
    }
    match unsafe { AbortSignal::from_napi_value(env.raw(), value.raw()) } {
        Ok(abort_signal) => {
            let flag = cancel.clone();
            abort_signal.on_abort(move || flag.store(true, Ordering::Relaxed));
            (Some(abort_signal), cancel, None)
        }
        Err(error) => (None, cancel, Some(error.reason)),
    }
}

fn map_kind(kind: &'static str) -> InterfaceKind {
    match kind {
        "wifi" => InterfaceKind::Wifi,
        "ethernet" => InterfaceKind::Ethernet,
        _ => InterfaceKind::Unknown,
    }
}

/// Classify an interface name from its native OS link type.
///
/// Throws when the interface does not exist or the OS query fails. There is
/// no name heuristic and no fallback classification.
#[napi]
pub fn classify_interface(name: String) -> Result<InterfaceKind> {
    platform::classify(&name).map(map_kind).map_err(wire_error)
}

/// Classify every OS interface by its native link type.
#[napi(ts_return_type = "Record<string, InterfaceKind>")]
pub fn classify_interfaces() -> Result<std::collections::HashMap<String, InterfaceKind>> {
    let interfaces = platform::interfaces().map_err(wire_error)?;
    Ok(interfaces
        .into_iter()
        .map(|iface: InterfaceInfo| (iface.name, InterfaceKind::from(iface.kind)))
        .collect())
}

pub struct PingTask {
    address: String,
    timeout_ms: u32,
    cancel: Arc<AtomicBool>,
    setup_error: Option<String>,
}

impl Task for PingTask {
    type Output = Option<f64>;
    type JsValue = Option<f64>;

    fn compute(&mut self) -> Result<Self::Output> {
        if let Some(error) = self.setup_error.take() {
            return Err(wire_error(error));
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err(wire_error("ERR_ABORTED: operation aborted".to_owned()));
        }
        let parsed = parse_address(&self.address)?;
        validate_ping(self.timeout_ms)?;
        platform::ping(parsed, self.timeout_ms as u64, &self.cancel).map_err(wire_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Send one ICMP Echo and resolve the round-trip time in milliseconds, or
/// `null` when no reply arrives before the timeout.
///
/// Rejects with a prefixed error (`ERR_ABORTED`, `ERR_ADDRESS_INVALID`,
/// `ERR_NO_ICMP_PERMISSION`, ...). There is no fallback.
#[napi(ts_return_type = "Promise<number | null>")]
pub fn ping(
    env: Env,
    address: String,
    timeout_ms: u32,
    #[napi(ts_arg_type = "AbortSignal")] signal: Option<Unknown<'_>>,
) -> Result<AsyncTask<PingTask>> {
    let (signal, cancel, setup_error) = prepare_signal(&env, signal);
    let task = PingTask {
        address,
        timeout_ms,
        cancel,
        setup_error,
    };
    Ok(match signal {
        Some(signal) => AsyncTask::with_signal(task, signal),
        None => AsyncTask::new(task),
    })
}

pub struct TraceTask {
    address: String,
    max_hops: u32,
    timeout_ms: u32,
    cancel: Arc<AtomicBool>,
    setup_error: Option<String>,
}

impl Task for TraceTask {
    type Output = Vec<types::Hop>;
    type JsValue = Vec<Hop>;

    fn compute(&mut self) -> Result<Self::Output> {
        if let Some(error) = self.setup_error.take() {
            return Err(wire_error(error));
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err(wire_error("ERR_ABORTED: operation aborted".to_owned()));
        }
        let parsed = parse_address(&self.address)?;
        let max_hops: u8 = self.max_hops.try_into().unwrap_or(0);
        check_limits(max_hops, self.timeout_ms)?;
        platform::trace(parsed, max_hops, self.timeout_ms as u64, &self.cancel).map_err(wire_error)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output
            .into_iter()
            .map(|hop| Hop {
                ttl: hop.ttl,
                router: hop.router.map(|router| router.to_string()),
                rtt_ms: hop.rtt_ms,
                timed_out: hop.timed_out,
                target: hop.target,
            })
            .collect())
    }
}

/// Run a TTL-limited ICMP Echo trace to an IP literal.
///
/// Each hop sends one probe; a hop without a TTL-exceeded/echo reply is
/// reported as timed out. Rejects with a prefixed error (`ERR_ABORTED`,
/// `ERR_ADDRESS_INVALID`, `ERR_NO_ICMP_PERMISSION`, ...).
#[napi(ts_return_type = "Promise<Hop[]>")]
pub fn traceroute(
    env: Env,
    address: String,
    max_hops: u32,
    timeout_ms: u32,
    #[napi(ts_arg_type = "AbortSignal")] signal: Option<Unknown<'_>>,
) -> Result<AsyncTask<TraceTask>> {
    let (signal, cancel, setup_error) = prepare_signal(&env, signal);
    let task = TraceTask {
        address,
        max_hops,
        timeout_ms,
        cancel,
        setup_error,
    };
    Ok(match signal {
        Some(signal) => AsyncTask::with_signal(task, signal),
        None => AsyncTask::new(task),
    })
}
