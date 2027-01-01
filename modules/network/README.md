# @open-orpheus/network

Native network diagnostics for Open Orpheus: ICMP Echo ping, TTL-limited ICMP
traceroute, and OS link-type classification (`wifi`, `ethernet`, `unknown`).
All three run through the OS directly; the diagnostic does **not** spawn
`ping`/`traceroute`/`tracert` and has no raw-socket or CLI fallback.

## API

- `classifyInterface(name: string): InterfaceKind` — classify one existing
  interface. Throws `ERR_INTERFACE_QUERY` when the interface is missing or the
  OS query fails.
- `classifyInterfaces(): Record<string, InterfaceKind>` — classify every OS
  interface. Linux reads `/sys/class/net`, macOS uses `SIOCGIFMEDIA`, Windows
  uses `GetAdaptersAddresses` (`IfType`).
- `ping(address: string, timeoutMs: number, signal?: AbortSignal): Promise<number | null>`
  — one ICMP Echo to an IPv4/IPv6 literal; resolves to the RTT in milliseconds
  or `null` when no reply arrives before `timeoutMs`.
- `traceroute(address: string, maxHops: number, timeoutMs: number, signal?: AbortSignal): Promise<Hop[]>`
  — one TTL-limited ICMP Echo per hop; resolves to the hops reached (stopping
  at the target). `timeoutMs` is the per-hop timeout.

Hostnames and host names are rejected with `ERR_ADDRESS_INVALID`; resolve them
to addresses before calling. `maxHops` is `1..64`, `timeoutMs` is `1..60000`.

### Cancellation

`ping` and `traceroute` observe an `AbortSignal`, including a signal that was
already aborted when the call started. A cancelled call rejects with an
`AbortError` or an error carrying the `ERR_ABORTED` prefix; the main-process
wrapper normalizes both to an `AbortError`. Unix probes poll in short slices so
cancellation is prompt; on Windows the synchronous IP Helper API cannot be
interrupted mid-wait, so cancellation is observed when the current call returns
and between hops.

### Errors

Errors carry a stable `ERR_*` prefix in `message`; the main-process wrapper
lifts it into `error.code`.

| Prefix                                              | Meaning                                                |
| --------------------------------------------------- | ------------------------------------------------------ |
| `ERR_NATIVE_LOAD`                                   | Addon could not be loaded (wrapper only)               |
| `ERR_ADDRESS_INVALID`                               | Address is not an IPv4/IPv6 literal                    |
| `ERR_INVALID_ARG`                                   | `timeoutMs` / `maxHops` / signal argument out of range |
| `ERR_ABORTED`                                       | Probe was cancelled                                    |
| `ERR_NO_ICMP_PERMISSION`                            | OS denied the unprivileged ICMP socket                 |
| `ERR_ICMP_UNAVAILABLE`                              | ICMP family/protocol unsupported                       |
| `ERR_ICMP_SOCKET`                                   | Socket setup (e.g. hop limit, error queue) failed      |
| `ERR_INTERFACE_QUERY`                               | Interface does not exist or the OS query failed        |
| `ERR_ICMP_SEND` / `ERR_ICMP_RECV` / `ERR_ICMP_POLL` | ICMP I/O failure                                       |
| `ERR_ICMP_PING` / `ERR_ICMP_TRACE`                  | Windows IP Helper error status                         |

Any failure rejects: a refused capability is reported, never disguised as a
timeout or replaced by a fallback.

## Platform notes

- **Linux**: unprivileged `SOCK_DGRAM` ICMP sockets. Ping/traceroute require
  the kernel's `net.ipv4.ping_group_range` to include the user's group
  (most desktop distributions do); otherwise the call rejects with
  `ERR_NO_ICMP_PERMISSION`. TTL-expired replies arrive on the socket error
  queue (`IP_RECVERR`/`IPV6_RECVERR`).
- **macOS**: unprivileged DGRAM ICMP sockets; Time Exceeded arrives on the
  normal receive path. Link kind comes from `SIOCGIFMEDIA`; unsupported media
  is `unknown`.
- **Windows**: IP Helper `IcmpSendEcho` (IPv4) and `Icmp6SendEcho2` (IPv6) with
  no administrator privilege required. Link kind comes from the NDIS `IfType`:
  `IF_TYPE_IEEE80211` → `wifi`, `IF_TYPE_ETHERNET_CSMACD` → `ethernet`, anything
  else → `unknown`.

## Tests

Native integration tests live in `__test__/` and run through the repository's
native test configuration:

```sh
pnpm build:native-tests
pnpm test:native modules/network
```
