import { expect, test } from "vitest";

import { InterfaceKind, classifyInterface, classifyInterfaces, ping, traceroute } from "../index";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function expectCapabilityOrResult<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    const message = errorMessage(error);
    // The Linux kernel grants unprivileged ICMP sockets per group
    // (`net.ipv4.ping_group_range`); a machine that denies the capability
    // must reject explicitly, never fall back to a CLI or fake a result.
    if (/^ERR_(NO_ICMP_PERMISSION|ICMP_UNAVAILABLE|ICMP_SOCKET):/.test(message)) {
      return null;
    }
    throw error;
  }
}

test("module exports the native network API", () => {
  expect(typeof classifyInterface).toBe("function");
  expect(typeof classifyInterfaces).toBe("function");
  expect(typeof ping).toBe("function");
  expect(typeof traceroute).toBe("function");
  expect(InterfaceKind.Wifi).toBe("wifi");
  expect(InterfaceKind.Ethernet).toBe("ethernet");
  expect(InterfaceKind.Unknown).toBe("unknown");
});

test("classifies every reported OS interface with a valid kind", () => {
  const kinds = classifyInterfaces();
  expect(kinds).toBeTypeOf("object");
  for (const kind of Object.values(kinds)) {
    expect(["wifi", "ethernet", "unknown"]).toContain(kind);
  }
});

test("rejects an unknown interface without name-heuristic fallback", () => {
  let error: unknown;
  try {
    classifyInterface("__open_orpheus_missing_interface__");
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(errorMessage(error)).toMatch(/^ERR_INTERFACE_QUERY:/);
});

test("rejects a hostname instead of resolving it", async () => {
  await expect(ping("example.com", 500)).rejects.toThrow(/^ERR_ADDRESS_INVALID:/);
  await expect(traceroute("example.com", 4, 500)).rejects.toThrow(/^ERR_ADDRESS_INVALID:/);
});

test("rejects a non-AbortSignal third argument", async () => {
  await expect(
    (ping as (address: string, timeout: number, signal: unknown) => unknown)("127.0.0.1", 500, {})
  ).rejects.toThrow(/^ERR_INVALID_ARG:/);
});

test("rejects out-of-range ping and traceroute arguments", async () => {
  await expect(ping("127.0.0.1", 0)).rejects.toThrow(/^ERR_INVALID_ARG:/);
  await expect(ping("127.0.0.1", 60_001)).rejects.toThrow(/^ERR_INVALID_ARG:/);
  await expect(traceroute("127.0.0.1", 0, 500)).rejects.toThrow(/^ERR_INVALID_ARG:/);
  await expect(traceroute("127.0.0.1", 65, 500)).rejects.toThrow(/^ERR_INVALID_ARG:/);
  await expect(traceroute("127.0.0.1", 4, 0)).rejects.toThrow(/^ERR_INVALID_ARG:/);
});

test("rejects immediately on a pre-aborted signal", async () => {
  const pingController = new AbortController();
  pingController.abort();
  await expect(ping("127.0.0.1", 500, pingController.signal)).rejects.toThrow(/^ERR_ABORTED:/);

  const traceController = new AbortController();
  traceController.abort();
  await expect(traceroute("127.0.0.1", 4, 500, traceController.signal)).rejects.toThrow(
    /^ERR_ABORTED:/
  );
});

test("observes an in-flight abort instead of resolving after the probe", async () => {
  for (const probe of [
    (signal: AbortSignal) => ping("198.51.100.1", 2_000, signal),
    (signal: AbortSignal) => traceroute("198.51.100.1", 4, 2_000, signal),
  ]) {
    const controller = new AbortController();
    const pending = probe(controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({
      name: expect.stringMatching(/^(AbortError|Error)$/),
    });
  }
});

test("pings loopback over IPv4 and IPv6", async () => {
  // A capability error is an allowed explicit failure; a resolution must be a
  // numeric RTT or `null` (no reply), never an empty/CLI-derived value.
  for (const address of ["127.0.0.1", "::1"]) {
    const result = await expectCapabilityOrResult(ping(address, 1_000));
    if (result !== null) {
      expect(result === null || typeof result === "number").toBe(true);
    }
  }
});

test("traces loopback and reports the target hop", async () => {
  const hops = await expectCapabilityOrResult(traceroute("127.0.0.1", 4, 1_000));
  if (hops === null) return;
  expect(hops.length).toBeGreaterThan(0);
  expect(hops.at(-1)).toMatchObject({ target: true, router: "127.0.0.1" });
  for (const hop of hops) {
    expect(typeof hop.ttl).toBe("number");
    expect(typeof hop.timedOut).toBe("boolean");
    expect(typeof hop.target).toBe("boolean");
  }
});
