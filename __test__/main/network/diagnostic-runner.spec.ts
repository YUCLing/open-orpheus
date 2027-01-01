import { describe, expect, it, vi } from "vitest";

import {
  DIAGNOSTIC_CONCURRENCY,
  DIAGNOSTIC_MAX_DOMAINS,
  parseDiagnosticParams,
  runDiagnostic,
} from "@main/network/diagnostic/runner";
import type {
  DiagnosticDependencies,
  DiagnosticEvent,
  DiagnosticFinishedEvent,
  NetworkDiagnosticParams,
} from "@main/network/diagnostic/types";

function baseDeps(overrides: Partial<DiagnosticDependencies> = {}): DiagnosticDependencies {
  return {
    now: () => 1000,
    checkOnline: () => true,
    collectSystemInfo: async () => ({
      basicInfo: {
        localIPv4: "192.168.90.128",
        localIPv6: "fe80::1",
        networkType: "ETHERNET",
      },
      inProxy: false,
      vpn: false,
      unreachable: false,
      httpdnsAvailable: false,
      ipv4Available: false,
      ipv6Available: false,
      restricted: false,
    }),
    resolveDomain: async (host) => [`198.51.100.${host.length}`],
    pingAddress: async (address) => `${address}|良好|0%|19ms`,
    tracerouteAddress: async () => ["  1    <1 ms 192.168.90.2"],
    measureDownload: async () => ({ bytesPerSecond: 10578 }),
    detectRestricted: async () => false,
    ...overrides,
  };
}

const PARAMS: NetworkDiagnosticParams = {
  global: {
    diagnoseId: "desktop_network_diagnose + 1",
    refer: "kefu",
    speedTestEnable: true,
    httpTestEnable: true,
    speedTestUrl: "https://d2.music.126.net/speed.txt",
  },
  domains: {
    "163cn.tv": [],
    "m801.music.126.net": [{ trouteStrategy: 1 }],
    "www.baidu.com": [],
  },
};

async function collect(
  params: NetworkDiagnosticParams | undefined,
  deps = baseDeps(),
  signal = new AbortController().signal,
  overallTimeoutMs?: number
): Promise<DiagnosticEvent[]> {
  const events: DiagnosticEvent[] = [];
  await runDiagnostic({
    params,
    emit: (event) => events.push(event),
    signal,
    dependencies: deps,
    overallTimeoutMs,
  });
  return events;
}

function finishedOf(events: DiagnosticEvent[]): DiagnosticFinishedEvent {
  const finished = events[events.length - 1];
  if (!finished || finished.type !== "finished") throw new Error("missing finished event");
  return finished;
}

describe("parseDiagnosticParams", () => {
  it("defaults missing fields and extracts trouteStrategy", () => {
    const parsed = parseDiagnosticParams({
      domains: { a: [], b: [{ trouteStrategy: 1 }], c: [{ trouteStrategy: -1 }] },
    });
    expect(parsed.refer).toBe("");
    expect(parsed.speedTestEnable).toBe(false);
    expect(parsed.diagnoseId).toMatch(/^desktop_network_diagnose \+ \d+$/);
    expect(parsed.domains).toEqual([
      { hostname: "a", trouteStrategy: 0 },
      { hostname: "b", trouteStrategy: 1 },
      { hostname: "c", trouteStrategy: 0 },
    ]);
  });

  it("caps the domain count with a warning", () => {
    const domains: Record<string, []> = {};
    for (let i = 0; i < DIAGNOSTIC_MAX_DOMAINS + 5; i++) domains[`host${i}`] = [];
    const parsed = parseDiagnosticParams({ domains });
    expect(parsed.domains).toHaveLength(DIAGNOSTIC_MAX_DOMAINS);
  });

  it("tolerates malformed params", () => {
    expect(parseDiagnosticParams(undefined).domains).toEqual([]);
    expect(parseDiagnosticParams({ domains: {} as never }).domains).toEqual([]);
  });
});

describe("runDiagnostic event stream", () => {
  it("emits the phases, per-unit progress, unit events, and finished summary", async () => {
    const events = await collect(PARAMS);
    const types = events.map((e) => e.type);
    expect(types.slice(0, 7)).toEqual(Array(7).fill("progress"));

    // Every domain has one domainTask event, and speedTest appears when enabled.
    expect(events.filter((e) => e.type === "domainTask")).toHaveLength(3);
    expect(events.filter((e) => e.type === "speedTest")).toEqual([
      {
        result: { speedAvgDownApp: 10578, speedAvgDownGlobal: 0 },
        type: "speedTest",
      },
    ]);

    const finished = finishedOf(events);
    expect(finished.result).toEqual({
      analyzeInfo: {
        analyzeResult: "",
        dnsProblem: {},
        errType: "None",
        errValue: "None",
        hasProblem: false,
      },
      basicInfo: {
        localIPv4: "192.168.90.128",
        localIPv6: "fe80::1",
        networkType: "ETHERNET",
      },
      diagnoseId: "desktop_network_diagnose + 1",
      diagnoseInfo: {
        "163cn.tv": {
          localdns: ["198.51.100.8"],
          ping: { "198.51.100.8": "198.51.100.8|良好|0%|19ms" },
          troute: {},
        },
        "m801.music.126.net": {
          localdns: ["198.51.100.18"],
          ping: { "198.51.100.18": "198.51.100.18|良好|0%|19ms" },
          troute: { "198.51.100.18": ["  1    <1 ms 192.168.90.2"] },
        },
        "www.baidu.com": {
          localdns: ["198.51.100.13"],
          ping: { "198.51.100.13": "198.51.100.13|良好|0%|19ms" },
          troute: {},
        },
      },
      httpdnsAvailable: false,
      inProxy: false,
      ipv4Available: false,
      ipv6Available: false,
      refer: "kefu",
      restricted: false,
      speedAvgDownApp: 10578,
      speedAvgDownGlobal: 0,
      unreachable: false,
      usetime: 0,
      vpn: false,
    });
  });

  it("runs the captive portal probe during NetAuth and reports restricted", async () => {
    const detectRestricted = vi.fn(async () => true);
    const events = await collect(PARAMS, baseDeps({ detectRestricted }));
    expect(detectRestricted).toHaveBeenCalledTimes(1);
    expect(detectRestricted).toHaveBeenCalledWith(expect.any(AbortSignal));
    const finished = finishedOf(events);
    expect(finished.result.restricted).toBe(true);
    const progress = events.filter((e) => e.type === "progress");
    const authStart = progress.findIndex((e) => e.result.currentTask.taskType === "NetAuth");
    expect(authStart).toBeGreaterThanOrEqual(0);
  });

  it("reports restricted false when the portal probe finds an open network", async () => {
    const events = await collect(PARAMS, baseDeps({ detectRestricted: async () => false }));
    expect(finishedOf(events).result.restricted).toBe(false);
  });

  it("emits progress before each unit's event and ends with finished at total 1", async () => {
    const events = await collect(PARAMS);
    const finishedIndex = events.findIndex((e) => e.type === "finished");
    const beforeFinished = events.slice(0, finishedIndex);
    for (let i = 0; i < beforeFinished.length; i++) {
      const event = beforeFinished[i]!;
      if (event.type !== "domainTask" && event.type !== "speedTest") continue;
      expect(beforeFinished[i - 1]?.type).toBe("progress");
    }
    const progress = beforeFinished.filter((e) => e.type === "progress");
    const lastProgress = progress[progress.length - 1]!;
    expect(lastProgress.type).toBe("progress");
    if (lastProgress.type === "progress") {
      expect(lastProgress.result.totalProgress).toEqual({ finished: true, progress: 1 });
      expect(lastProgress.result.taskProgress.Domains).toEqual({ finished: true, progress: 1 });
      expect(lastProgress.result.currentTask).toEqual({ taskType: "Domains" });
    }
  });

  it("only runs traceroute for domains with trouteStrategy", async () => {
    const tracerouteAddress = vi.fn(async () => ["  1    <1 ms 192.168.90.2"]);
    await collect(PARAMS, baseDeps({ tracerouteAddress }));
    expect(tracerouteAddress).toHaveBeenCalledTimes(1);
    expect(tracerouteAddress).toHaveBeenCalledWith("198.51.100.18", expect.any(AbortSignal));
  });

  it("contains DNS, speed, and captive-portal failures", async () => {
    const deps = baseDeps({
      resolveDomain: async () => {
        throw new Error("dns down");
      },
      measureDownload: async () => {
        throw new Error("speed down");
      },
    });
    const events = await collect(PARAMS, deps);
    expect(events.filter((e) => e.type === "domainTask")).toHaveLength(3);
    const finished = finishedOf(events);
    for (const result of Object.values(finished.result.diagnoseInfo)) {
      expect(result).toEqual({ localdns: [], ping: {}, troute: {} });
    }
    expect(finished.result.speedAvgDownApp).toBe(0);
    expect(events.filter((e) => e.type === "speedTest")).toEqual([
      { result: { speedAvgDownApp: 0, speedAvgDownGlobal: 0 }, type: "speedTest" },
    ]);

    const events2 = await collect(
      { global: { speedTestEnable: false }, domains: { a: [] } },
      baseDeps({
        detectRestricted: async () => {
          throw new Error("portal down");
        },
      })
    );
    expect(finishedOf(events2).result.restricted).toBe(false);
  });

  it("rejects the run when a native ping probe fails", async () => {
    const failure = new Error("ERR_NO_ICMP_PERMISSION: denied");
    const pingAddress = vi.fn(async () => {
      throw failure;
    });
    await expect(collect(PARAMS, baseDeps({ pingAddress }))).rejects.toBe(failure);
    expect(pingAddress).toHaveBeenCalled();
  });

  it("rejects the run when a native traceroute probe fails", async () => {
    const failure = new Error("ERR_NO_ICMP_PERMISSION: denied");
    const tracerouteAddress = vi.fn(async () => {
      throw failure;
    });
    await expect(collect(PARAMS, baseDeps({ tracerouteAddress }))).rejects.toBe(failure);
    expect(tracerouteAddress).toHaveBeenCalledTimes(1);
  });

  it("rejects the run when native system info collection fails", async () => {
    const failure = new Error("ERR_NATIVE_LOAD: missing addon");
    const collectSystemInfo = vi.fn(async () => {
      throw failure;
    });
    await expect(collect(PARAMS, baseDeps({ collectSystemInfo }))).rejects.toBe(failure);
  });

  it("counts one fewer unit when the speed test is disabled", async () => {
    const events = await collect({
      global: { ...PARAMS.global, speedTestEnable: false },
      domains: PARAMS.domains,
    });
    expect(events.some((e) => e.type === "speedTest")).toBe(false);
    const progress = events.filter((e) => e.type === "progress");
    // 3 domain units makes 6 total units; the first unit is 4/6.
    const completed = progress.filter((e) => e.result?.taskProgress?.Domains?.progress);
    expect(completed.map((e) => e.result.taskProgress.Domains.progress)).toEqual([1 / 3, 2 / 3, 1]);
    expect(finishedOf(events).result.speedAvgDownApp).toBe(0);
  });

  it("finishes immediately with no domains and no speed test", async () => {
    const events = await collect({ global: {}, domains: {} });
    expect(events.filter((e) => e.type === "progress")).toHaveLength(8);
    expect(finishedOf(events).result.diagnoseInfo).toEqual({});
    expect(finishedOf(events).result.speedAvgDownApp).toBe(0);
  });

  it("caps concurrency while still running every domain", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolveDomain = vi.fn(async (host: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return [`198.51.100.${host.length}`];
    });
    const domains: Record<string, []> = {};
    for (let i = 0; i < DIAGNOSTIC_CONCURRENCY + 4; i++) domains[`h${i}`] = [];
    const events = await collect(
      { global: { speedTestEnable: false }, domains },
      baseDeps({ resolveDomain })
    );
    expect(resolveDomain).toHaveBeenCalledTimes(DIAGNOSTIC_CONCURRENCY + 4);
    expect(maxInFlight).toBeLessThanOrEqual(DIAGNOSTIC_CONCURRENCY);
    expect(Object.keys(finishedOf(events).result.diagnoseInfo)).toHaveLength(
      DIAGNOSTIC_CONCURRENCY + 4
    );
  });

  it("finishes with partial data when the overall timeout fires", async () => {
    const resolveDomain = vi.fn(
      (host: string, signal: AbortSignal) =>
        new Promise<string[]>((resolve, reject) => {
          if (host === "fast") return resolve(["1.2.3.4"]);
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    const events = await collect(
      { global: { speedTestEnable: false }, domains: { fast: [], slow: [] } },
      baseDeps({ resolveDomain }),
      new AbortController().signal,
      10
    );
    const finished = finishedOf(events);
    expect(finished.result.diagnoseInfo.fast).toMatchObject({
      localdns: ["1.2.3.4"],
    });
    expect(finished.result.diagnoseInfo.slow).toEqual({
      localdns: [],
      ping: {},
      troute: {},
    });
    const progress = events.filter((e) => e.type === "progress");
    expect(progress[progress.length - 1]!.result.totalProgress).toEqual({
      finished: true,
      progress: 1,
    });
  });

  it("keeps successful probe data and drops failures when the overall timeout fires", async () => {
    const pingAddress = vi.fn(
      (address: string, signal: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          if (address === "198.51.100.13") return resolve("fast|良好|0%|1ms");
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    const events = await collect(
      { global: { speedTestEnable: false }, domains: { "www.baidu.com": [] } },
      baseDeps({ pingAddress }),
      new AbortController().signal,
      10
    );
    // The run finished with partial data instead of rejecting on the timeout.
    expect(finishedOf(events).result.diagnoseInfo["www.baidu.com"]).toMatchObject({
      localdns: ["198.51.100.13"],
    });
  });

  it("does not wait for a probe that ignores the abort signal on timeout", async () => {
    const resolveDomain = vi.fn(() => new Promise<string[]>(() => undefined));
    const events = await collect(
      { global: { speedTestEnable: false }, domains: { hang: [] } },
      baseDeps({ resolveDomain }),
      new AbortController().signal,
      10
    );
    expect(finishedOf(events).result.diagnoseInfo.hang).toEqual({
      localdns: [],
      ping: {},
      troute: {},
    });
  });

  it("emits nothing further and resolves null when the caller aborts", async () => {
    const controller = new AbortController();
    const resolveDomain = vi.fn(
      (_host: string, signal: AbortSignal) =>
        new Promise<string[]>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    const events: DiagnosticEvent[] = [];
    const run = runDiagnostic({
      params: { global: { speedTestEnable: false }, domains: { a: [] } },
      emit: (event) => events.push(event),
      signal: controller.signal,
      dependencies: baseDeps({ resolveDomain }),
    });
    await Promise.resolve();
    const countBeforeAbort = events.length;
    controller.abort(new Error("destroyed"));
    await expect(run).resolves.toBeNull();
    expect(events).toHaveLength(countBeforeAbort);
    expect(events.some((e) => e.type === "finished")).toBe(false);
  });
});
