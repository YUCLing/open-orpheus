import { describe, expect, it, vi } from "vitest";

import {
  deriveBasicInfo,
  deriveSystemInfo,
  hasVpnInterface,
  isLinkLocalIPv6,
  isProxyConfigured,
  isVpnInterface,
} from "@main/network/diagnostic/system";
import type os from "node:os";

function iface(
  address: string,
  family: "IPv4" | "IPv6",
  internal = false
): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: "",
    family,
    mac: "",
    internal,
    cidr: null,
  } as os.NetworkInterfaceInfo;
}

describe("deriveBasicInfo", () => {
  it("derives IPv4, IPv6, and network type from active interfaces", () => {
    const info = deriveBasicInfo(
      {
        lo: [iface("127.0.0.1", "IPv4", true)],
        eth0: [iface("192.168.90.128", "IPv4"), iface("fe80::1", "IPv6")],
        wlan0: [iface("10.0.0.2", "IPv4", true)],
      },
      () => "ethernet"
    );
    expect(info).toEqual({
      localIPv4: "192.168.90.128",
      localIPv6: "fe80::1",
      networkType: "ETHERNET",
    });
  });

  it("prefers a global IPv6 over a link-local one", () => {
    const info = deriveBasicInfo(
      {
        eth0: [iface("fe80::eada:84aa:7348:ba45", "IPv6"), iface("2408:8207::1", "IPv6")],
      },
      () => "unknown"
    );
    expect(info.localIPv6).toBe("2408:8207::1");
    expect(isLinkLocalIPv6("fe80::eada:84aa:7348:ba45")).toBe(true);
    expect(isLinkLocalIPv6("2408:8207::1")).toBe(false);
  });

  it("maps native link kinds to the diagnostic network type", () => {
    expect(deriveBasicInfo({ wlan0: [iface("10.0.0.2", "IPv4")] }, () => "wifi").networkType).toBe(
      "WIFI"
    );
    expect(
      deriveBasicInfo({ eth0: [iface("10.0.0.2", "IPv4")] }, () => "ethernet").networkType
    ).toBe("ETHERNET");
    // An unknown native kind never masquerades as ethernet.
    expect(
      deriveBasicInfo({ docker0: [iface("172.17.0.2", "IPv4")] }, () => "unknown").networkType
    ).toBe("UNKNOWN");
    // Ethernet wins when both kinds carry active addresses, matching the
    // existing preference for the wired connection.
    expect(
      deriveBasicInfo(
        {
          wlan0: [iface("10.0.0.2", "IPv4")],
          eth0: [iface("192.168.1.2", "IPv4")],
        },
        (name) => (name === "wlan0" ? "wifi" : "ethernet")
      ).networkType
    ).toBe("ETHERNET");
  });

  it("reports UNKNOWN when no active address exists", () => {
    expect(deriveBasicInfo({}, () => "unknown").networkType).toBe("UNKNOWN");
    expect(
      deriveBasicInfo({ lo: [iface("127.0.0.1", "IPv4", true)] }, () => "unknown").networkType
    ).toBe("UNKNOWN");
  });

  it("queries native classification only for interfaces with active addresses", () => {
    const classify = vi.fn((name: string): "wifi" | "unknown" =>
      name === "wlan0" ? "wifi" : "unknown"
    );
    deriveBasicInfo(
      {
        lo: [iface("127.0.0.1", "IPv4", true)],
        wlan0: [iface("10.0.0.2", "IPv4")],
      },
      classify
    );
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledWith("wlan0");
  });

  it("propagates native classification failures", () => {
    const error = Object.assign(new Error("ERR_INTERFACE_QUERY: no such interface: wlan0"), {
      code: "ERR_INTERFACE_QUERY",
    });
    expect(() =>
      deriveBasicInfo({ wlan0: [iface("10.0.0.2", "IPv4")] }, () => {
        throw error;
      })
    ).toThrow(error);
  });
});

describe("deriveSystemInfo", () => {
  it("uses native kinds and treats a missing kind as unknown", () => {
    const info = deriveSystemInfo({
      interfaces: {
        eth0: [iface("192.168.1.2", "IPv4")],
        wlan0: [iface("10.0.0.2", "IPv4")],
        docker0: [iface("172.17.0.2", "IPv4")],
      },
      kinds: { eth0: "ethernet", wlan0: "wifi" },
      isVpn: () => false,
    });
    expect(info.basicInfo).toEqual({
      localIPv4: "192.168.1.2",
      localIPv6: "",
      networkType: "ETHERNET",
    });
  });

  it("propagates a classifier failure and uses wifi when only wifi is active", () => {
    const error = Object.assign(new Error("ERR_INTERFACE_QUERY: query failed"), {
      code: "ERR_INTERFACE_QUERY",
    });
    expect(() =>
      deriveSystemInfo({
        interfaces: { wlan0: [iface("10.0.0.2", "IPv4")] },
        classify: () => {
          throw error;
        },
      })
    ).toThrow(error);
    expect(
      deriveSystemInfo({
        interfaces: { wlan0: [iface("10.0.0.2", "IPv4")] },
        kinds: { wlan0: "wifi" },
        isVpn: () => false,
      }).basicInfo.networkType
    ).toBe("WIFI");
  });
});

describe("flags", () => {
  it("detects VPN interfaces only when they have an active address", () => {
    expect(isVpnInterface("utun3")).toBe(true);
    expect(isVpnInterface("tun0")).toBe(true);
    expect(isVpnInterface("eth0")).toBe(false);
    expect(hasVpnInterface({ tun0: [iface("10.8.0.2", "IPv4", false)] })).toBe(true);
    expect(hasVpnInterface({ tun0: [iface("10.8.0.2", "IPv4", true)] })).toBe(false);
  });

  it("recognizes a configured non-none proxy setting", () => {
    expect(isProxyConfigured(undefined)).toBe(false);
    expect(isProxyConfigured("")).toBe(false);
    expect(isProxyConfigured('{"Type":"none"}')).toBe(false);
    expect(isProxyConfigured('{"Type":"http","http":{"Host":"h","Port":"1"}}')).toBe(true);
    expect(isProxyConfigured("not json")).toBe(false);
    expect(isProxyConfigured('{"Type":"ie"}')).toBe(true);
  });

  it("maps offline hosts to unreachable and keeps capture defaults", () => {
    const info = deriveSystemInfo({
      interfaces: { eth0: [iface("192.168.1.2", "IPv4")] },
      proxySetting: '{"Type":"socks5"}',
      online: false,
      classify: () => "ethernet",
      isVpn: () => false,
    });
    expect(info).toEqual({
      basicInfo: {
        localIPv4: "192.168.1.2",
        localIPv6: "",
        networkType: "ETHERNET",
      },
      inProxy: true,
      vpn: false,
      unreachable: true,
      httpdnsAvailable: false,
      ipv4Available: false,
      ipv6Available: false,
      restricted: false,
    });
  });
});

describe("collectSystemInfo", () => {
  it("propagates native interface query failures", async () => {
    vi.resetModules();
    vi.doMock("@main/network/diagnostic/native", () => ({
      nativeClassifyInterfaces: () => {
        const error = Object.assign(new Error("ERR_NATIVE_LOAD: missing addon"), {
          code: "ERR_NATIVE_LOAD",
        });
        throw error;
      },
      nativeClassifyInterface: vi.fn(),
    }));
    vi.doMock("electron", () => ({ net: { isOnline: () => true } }));
    vi.doMock("@main/settings", () => ({ kv: { get: async () => undefined } }));
    vi.doMock("@shared/settings", () => ({ SETTINGS: { kProxy: "proxy" } }));
    const { collectSystemInfo: freshCollect } = await import("@main/network/diagnostic/system");
    await expect(freshCollect()).rejects.toMatchObject({ code: "ERR_NATIVE_LOAD" });
  });
});
