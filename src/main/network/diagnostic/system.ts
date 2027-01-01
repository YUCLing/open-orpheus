import os from "node:os";

import type { InterfaceKind } from "./native";
import { nativeClassifyInterface, nativeClassifyInterfaces } from "./native";
import type { DiagnosticBasicInfo, DiagnosticSystemInfo } from "./types";

const VPN_INTERFACE = /^(tun|tap|ppp|wg|utun|tailscale|zt|vpn)/i;

export function isVpnInterface(name: string): boolean {
  return VPN_INTERFACE.test(name);
}

export function isLinkLocalIPv6(address: string): boolean {
  return /^fe[89ab][0-9a-f]:/i.test(address);
}

/**
 * Derive `basicInfo` from active, non-internal network interfaces.
 *
 * `os.networkInterfaces()` returns entries in interface order; the first
 * non-internal IPv4 wins, and for IPv6 a global address is preferred over a
 * link-local one (link-local is used only when nothing else exists). The
 * link kind comes from the native query, never from interface-name heuristics;
 * an interface the native query reports as unknown does not make the network
 * type "ETHERNET".
 */
export function deriveBasicInfo(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  classify: (name: string) => InterfaceKind = (name) => nativeClassifyInterface(name)
): DiagnosticBasicInfo {
  let localIPv4 = "";
  let localIPv6 = "";
  let hasEthernet = false;
  let hasWifi = false;

  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses) continue;
    const active = addresses.filter((info) => !info.internal);
    if (active.length === 0) continue;
    // Only active, non-internal interfaces are classified: a down adapter or
    // loopback that the OS no longer lists must not fail the whole query.
    const kind = classify(name);
    for (const info of active) {
      const family = String(info.family);
      const v4 = family === "IPv4" || family === "4";
      const v6 = family === "IPv6" || family === "6";
      if (!v4 && !v6) continue;
      if (kind === "wifi") hasWifi = true;
      else if (kind === "ethernet") hasEthernet = true;

      if (v4 && !localIPv4) localIPv4 = info.address;
      if (v6) {
        if (!localIPv6) localIPv6 = info.address;
        else if (isLinkLocalIPv6(localIPv6) && !isLinkLocalIPv6(info.address)) {
          localIPv6 = info.address;
        }
      }
    }
  }

  const networkType =
    localIPv4 || localIPv6 ? (hasEthernet ? "ETHERNET" : hasWifi ? "WIFI" : "UNKNOWN") : "UNKNOWN";
  return { localIPv4, localIPv6, networkType };
}

export function hasVpnInterface(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  isVpn: (name: string) => boolean = isVpnInterface
): boolean {
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses?.some((info) => !info.internal)) continue;
    if (isVpn(name)) return true;
  }
  return false;
}

/** A configured proxy setting counts as "in proxy" unless it explicitly says none. */
export function isProxyConfigured(rawProxy: unknown): boolean {
  if (typeof rawProxy !== "string" || !rawProxy) return false;
  try {
    const parsed = JSON.parse(rawProxy) as { Type?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return false;
    return typeof parsed.Type === "string" && parsed.Type !== "none";
  } catch {
    return false;
  }
}

export interface SystemInfoInputs {
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /** Native link kinds; when omitted, each interface is queried natively. */
  kinds?: Record<string, InterfaceKind>;
  proxySetting?: unknown;
  online?: boolean;
  classify?: (name: string) => InterfaceKind;
  isVpn?: (name: string) => boolean;
}

/**
 * Build the diagnostic's system summary. Flags the native client derives from
 * its HTTP-DNS subsystem (`httpdnsAvailable`, `ipv4Available`, `ipv6Available`)
 * have no equivalent probe here and stay at their captured defaults, false.
 * `restricted` defaults to false and is overwritten by the runner with the
 * captive-portal probe result; the derivable flags come from the local system.
 */
export function deriveSystemInfo(inputs: SystemInfoInputs = {}): DiagnosticSystemInfo {
  const interfaces = inputs.interfaces ?? os.networkInterfaces();
  const online = inputs.online ?? true;
  const kinds = inputs.kinds;
  const classify =
    inputs.classify ??
    (kinds
      ? (name: string): InterfaceKind => kinds[name] ?? "unknown"
      : (name: string): InterfaceKind => nativeClassifyInterface(name));
  return {
    basicInfo: deriveBasicInfo(interfaces, classify),
    inProxy: isProxyConfigured(inputs.proxySetting),
    vpn: hasVpnInterface(interfaces, inputs.isVpn ?? isVpnInterface),
    unreachable: !online,
    httpdnsAvailable: false,
    ipv4Available: false,
    ipv6Available: false,
    restricted: false,
  };
}

/**
 * Collect system info from the live process: native interface query, native
 * link-kind classification, Electron reachability and the configured proxy.
 *
 * The native query is required: a missing addon or a failed OS query rejects
 * the diagnostic instead of guessing a network type from interface names.
 */
export async function collectSystemInfo(): Promise<DiagnosticSystemInfo> {
  // Query the native interface kinds before any async setup: a missing addon
  // or failed OS query must reject the diagnostic promptly, not be masked by
  // an Electron or settings lookup.
  const kinds = nativeClassifyInterfaces();

  let online = true;
  try {
    const { net } = await import("electron");
    online = net.isOnline();
  } catch {
    // Without Electron's net module, fall back to reporting online so the
    // diagnostic still runs; reachability comes from the probes themselves.
    online = true;
  }

  let proxySetting: unknown;
  try {
    const [{ kv: settings }, { SETTINGS }] = await Promise.all([
      import("@main/settings"),
      import("@shared/settings"),
    ]);
    proxySetting = await settings.get(SETTINGS.kProxy);
  } catch {
    proxySetting = undefined;
  }

  return deriveSystemInfo({
    interfaces: os.networkInterfaces(),
    kinds,
    proxySetting,
    online,
  });
}
