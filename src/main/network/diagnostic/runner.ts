import { DiagnosticProgressTracker } from "./progress";
import type {
  DiagnosticDependencies,
  DiagnosticDomainResult,
  DiagnosticDomainSpec,
  DiagnosticEvent,
  DiagnosticFinishedEvent,
  DiagnosticFinishedResult,
  DiagnosticProgressEvent,
  NetworkDiagnosticParams,
} from "./types";

export const DIAGNOSTIC_OVERALL_TIMEOUT_MS = 30_000;
export const DIAGNOSTIC_CONCURRENCY = 6;
export const DIAGNOSTIC_MAX_DOMAINS = 64;

type Emit = (event: DiagnosticEvent) => void;

function normalizeDomainConfig(config: unknown): number {
  const entry = Array.isArray(config)
    ? config.find((item) => item && typeof item === "object")
    : undefined;
  const strategy = (entry as { trouteStrategy?: unknown } | undefined)?.trouteStrategy;
  return typeof strategy === "number" && Number.isFinite(strategy) && strategy > 0 ? strategy : 0;
}

export interface ParsedDiagnosticParams {
  diagnoseId: string;
  refer: string;
  speedTestEnable: boolean;
  speedTestUrl: string;
  domains: DiagnosticDomainSpec[];
}

/** Extract validated domain specs, capping the count and defaulting options. */
export function parseDiagnosticParams(
  params: NetworkDiagnosticParams | undefined
): ParsedDiagnosticParams {
  const global = params?.global ?? {};
  const diagnoseId =
    typeof global.diagnoseId === "string" && global.diagnoseId
      ? global.diagnoseId
      : `desktop_network_diagnose + ${Date.now()}`;
  const refer = typeof global.refer === "string" ? global.refer : "";
  const speedTestEnable = global.speedTestEnable === true;
  const speedTestUrl = typeof global.speedTestUrl === "string" ? global.speedTestUrl : "";

  const rawDomains = params?.domains && typeof params.domains === "object" ? params.domains : {};
  const entries = Object.entries(rawDomains);
  if (entries.length > DIAGNOSTIC_MAX_DOMAINS) {
    LOGGER.warn(
      { received: entries.length, kept: DIAGNOSTIC_MAX_DOMAINS },
      "Network diagnostic domain list truncated"
    );
  }
  const domains: DiagnosticDomainSpec[] = [];
  for (const [hostname, config] of entries.slice(0, DIAGNOSTIC_MAX_DOMAINS)) {
    if (!hostname) continue;
    domains.push({ hostname, trouteStrategy: normalizeDomainConfig(config) });
  }
  return { diagnoseId, refer, speedTestEnable, speedTestUrl, domains };
}

async function runDomainUnit(
  spec: DiagnosticDomainSpec,
  signal: AbortSignal,
  dependencies: DiagnosticDependencies
): Promise<DiagnosticDomainResult> {
  const result: DiagnosticDomainResult = { localdns: [], ping: {}, troute: {} };
  let addresses: string[] = [];
  try {
    addresses = await dependencies.resolveDomain(spec.hostname, signal);
  } catch (error) {
    LOGGER.debug({ hostname: spec.hostname, err: error }, "Network diagnostic DNS lookup failed");
  }
  result.localdns = addresses;

  if (addresses.length > 0 && !signal.aborted) {
    const first = addresses[0]!;
    const pingPromise = dependencies.pingAddress(first, signal).then((ping) => {
      if (ping) result.ping[first] = ping;
    });
    const tracePromise =
      spec.trouteStrategy > 0
        ? dependencies.tracerouteAddress(first, signal).then((trace) => {
            if (trace.length > 0) result.troute[first] = trace;
          })
        : Promise.resolve();
    const results = await Promise.allSettled([pingPromise, tracePromise]);
    const failure = results.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected"
    );
    // A probe rejection is a diagnostic failure unless the run itself was
    // cancelled (external abort or the overall timeout). On cancellation any
    // successful probe result is kept and failures are dropped; otherwise the
    // first failure propagates unchanged.
    if (failure && !signal.aborted) throw failure.reason;
  }

  return result;
}

async function measureSpeedUnit(
  url: string,
  signal: AbortSignal,
  dependencies: DiagnosticDependencies
): Promise<{ speedAvgDownApp: number; speedAvgDownGlobal: number }> {
  let bytesPerSecond = 0;
  try {
    const measured = await dependencies.measureDownload(url, signal);
    bytesPerSecond = measured.bytesPerSecond;
  } catch (error) {
    LOGGER.debug({ err: error }, "Network diagnostic speed test failed");
  }
  return { speedAvgDownApp: bytesPerSecond, speedAvgDownGlobal: 0 };
}

export interface RunDiagnosticOptions {
  params: NetworkDiagnosticParams | undefined;
  emit: Emit;
  signal: AbortSignal;
  dependencies: DiagnosticDependencies;
  overallTimeoutMs?: number;
}

/**
 * Execute one full diagnostic run and emit its callback events.
 *
 * Resolves with the final event, or `null` when the caller's signal aborted
 * (external cancellation: window destroyed or superseded) before completion.
 * DNS, speed and captive-portal failures are contained; native ICMP and
 * interface-query failures reject the run so a missing or refused capability
 * is reported instead of being disguised as "no reply". An internal overall
 * timeout still emits a final progress snapshot and a `finished` event with
 * partial data.
 */
export async function runDiagnostic(
  options: RunDiagnosticOptions
): Promise<DiagnosticFinishedEvent | null> {
  const { params, signal, dependencies } = options;
  const startedAt = dependencies.now();
  const { diagnoseId, refer, speedTestEnable, speedTestUrl, domains } =
    parseDiagnosticParams(params);
  const unitCount = domains.length + (speedTestEnable ? 1 : 0);
  const tracker = new DiagnosticProgressTracker(unitCount);
  let lastSpeed = { speedAvgDownApp: 0, speedAvgDownGlobal: 0 };

  const timeoutMs = options.overallTimeoutMs ?? DIAGNOSTIC_OVERALL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => controller.abort(signal.reason);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Network diagnostic timed out"));
  }, timeoutMs);

  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener("abort", onExternalAbort, { once: true });

  const runSignal = controller.signal;
  // External abort suppresses all further events; timeout still reports.
  const emit = (event: DiagnosticEvent): void => {
    if (signal.aborted) return;
    options.emit(event);
  };
  const emitProgress = (snapshot: DiagnosticProgressEvent["result"]): void => {
    emit({ result: snapshot, type: "progress" } satisfies DiagnosticProgressEvent);
  };

  try {
    // #region Sequential startup phases
    emit({ result: tracker.startPhase("NetConnect"), type: "progress" });
    let online = true;
    try {
      online = dependencies.checkOnline();
    } catch {
      online = true;
    }
    emit({ result: tracker.finishPhase("NetConnect"), type: "progress" });

    emit({ result: tracker.startPhase("NetAuth"), type: "progress" });
    let restricted = false;
    try {
      restricted = await dependencies.detectRestricted(runSignal);
    } catch (error) {
      LOGGER.debug({ err: error }, "Network diagnostic captive portal probe failed");
    }
    emit({ result: tracker.finishPhase("NetAuth"), type: "progress" });

    emit({ result: tracker.startPhase("NetProxy"), type: "progress" });
    // System info can depend on Electron/settings, so collect it concurrently.
    // A failure is fatal (there is no network-type guess to fall back on), but
    // wait until the aggregate step to rethrow so the progress stream is not
    // left with an unobserved rejection in the meantime.
    const systemInfoPromise = dependencies.collectSystemInfo();
    systemInfoPromise.catch(() => undefined);
    emit({ result: tracker.finishPhase("NetProxy"), type: "progress" });

    emit({ result: tracker.startPhase("Domains"), type: "progress" });
    // #endregion

    // #region Domain/speed units through a bounded pool
    const domainResults = new Map<string, DiagnosticDomainResult>();
    const pendingUnits: Array<"speed" | number> = [];
    if (speedTestEnable) pendingUnits.push("speed");
    for (let i = 0; i < domains.length; i++) pendingUnits.push(i);

    if (unitCount === 0) {
      emit({ result: tracker.complete(), type: "progress" });
    } else {
      let nextIndex = 0;
      const runNext = async (): Promise<void> => {
        for (;;) {
          if (runSignal.aborted) return;
          const index = nextIndex++;
          if (index >= pendingUnits.length) return;
          const unit = pendingUnits[index]!;
          if (unit === "speed") {
            const speedResult = await measureSpeedUnit(speedTestUrl, runSignal, dependencies);
            lastSpeed = speedResult;
            if (runSignal.aborted) return;
            emitProgress(tracker.completeUnit());
            emit({ result: speedResult, type: "speedTest" });
          } else {
            const spec = domains[unit]!;
            const result = await runDomainUnit(spec, runSignal, dependencies);
            domainResults.set(spec.hostname, result);
            if (runSignal.aborted) return;
            emitProgress(tracker.completeUnit());
            emit({ result: { [spec.hostname]: result }, type: "domainTask" });
          }
        }
      };
      const workers = Math.min(DIAGNOSTIC_CONCURRENCY, pendingUnits.length);
      const aborted = new Promise<"aborted">((resolve) => {
        if (runSignal.aborted) return resolve("aborted");
        runSignal.addEventListener("abort", () => resolve("aborted"), { once: true });
      });
      // Do not wait for a probe that ignores its signal: cancellation and the
      // overall timeout must let the run finish promptly.
      await Promise.race([Promise.all(Array.from({ length: workers }, () => runNext())), aborted]);
    }
    // #endregion

    if (signal.aborted) {
      // Caller cancelled: fill nothing, report nothing.
      return null;
    }

    if (!tracker.snapshot().totalProgress.finished) {
      emit({ result: tracker.complete(), type: "progress" });
    }

    // Guarantee every requested host appears in the aggregate result.
    for (const spec of domains) {
      if (!domainResults.has(spec.hostname)) {
        domainResults.set(spec.hostname, { localdns: [], ping: {}, troute: {} });
      }
    }
    const diagnoseInfo: Record<string, DiagnosticDomainResult> = {};
    for (const spec of domains) {
      diagnoseInfo[spec.hostname] = domainResults.get(spec.hostname)!;
    }

    const systemInfo = await systemInfoPromise;
    // The captive-portal probe owns `restricted`; a portal intercepting the
    // probe is what "应用禁用" (login-required network) means here.
    systemInfo.restricted = restricted;

    const finishedResult: DiagnosticFinishedResult = {
      analyzeInfo: {
        analyzeResult: "",
        dnsProblem: {},
        errType: "None",
        errValue: "None",
        hasProblem: false,
      },
      basicInfo: systemInfo.basicInfo,
      diagnoseId,
      diagnoseInfo,
      httpdnsAvailable: systemInfo.httpdnsAvailable,
      inProxy: systemInfo.inProxy,
      ipv4Available: systemInfo.ipv4Available,
      ipv6Available: systemInfo.ipv6Available,
      refer,
      restricted: systemInfo.restricted,
      speedAvgDownApp: lastSpeed.speedAvgDownApp,
      speedAvgDownGlobal: lastSpeed.speedAvgDownGlobal,
      unreachable: systemInfo.unreachable || !online,
      usetime: Math.max(0, Math.round(dependencies.now() - startedAt)),
      vpn: systemInfo.vpn,
    };
    const finishedEvent: DiagnosticFinishedEvent = { result: finishedResult, type: "finished" };
    LOGGER.debug(
      { diagnoseId, domains: domains.length, usetime: finishedResult.usetime, timedOut },
      "Network diagnostic finished"
    );
    emit(finishedEvent);
    return finishedEvent;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onExternalAbort);
    // Cancel any probes still running after an early failure so they cannot
    // outlive the run (the caller's own controller stays untouched).
    if (!controller.signal.aborted) {
      controller.abort(new Error("Network diagnostic finished"));
    }
  }
}

export default runDiagnostic;
