/**
 * Wire shapes for the `network.diagnostic` callback stream.
 *
 * These mirror the events the NCM desktop client emits to its kefu network
 * diagnostic page: a `progress` phase stream, one `domainTask` per host, an
 * optional `speedTest`, and one aggregate `finished` payload. Field names are
 * part of the protocol, so they stay camelCase exactly as captured.
 */

export type DiagnosticTaskType = "NetConnect" | "NetAuth" | "NetProxy" | "Domains";

export interface DiagnosticProgressValue {
  finished: boolean;
  progress: number;
}

export interface DiagnosticProgressSnapshot {
  currentTask: { taskType: DiagnosticTaskType };
  taskProgress: Record<DiagnosticTaskType, DiagnosticProgressValue>;
  totalProgress: DiagnosticProgressValue;
}

export interface DiagnosticProgressEvent {
  result: DiagnosticProgressSnapshot;
  type: "progress";
}

export interface DiagnosticDomainConfig {
  trouteStrategy?: number;
}

export interface DiagnosticGlobalParams {
  diagnoseId?: string;
  refer?: string;
  speedTestEnable?: boolean;
  httpTestEnable?: boolean;
  speedTestUrl?: string;
}

export interface NetworkDiagnosticParams {
  global?: DiagnosticGlobalParams;
  domains?: Record<string, DiagnosticDomainConfig[] | undefined>;
}

/**
 * A domain probe result. Values are raw strings for ping (`"<ip>|<quality>|<loss>%|<rtt>ms"`)
 * and traceroute output lines, matching what the native client expects to display.
 */
export interface DiagnosticDomainResult {
  localdns: string[];
  ping: Record<string, string>;
  troute: Record<string, string[]>;
}

export interface DiagnosticDomainTaskEvent {
  result: Record<string, DiagnosticDomainResult>;
  type: "domainTask";
}

export interface DiagnosticSpeedTestResult {
  speedAvgDownApp: number;
  speedAvgDownGlobal: number;
}

export interface DiagnosticSpeedTestEvent {
  result: DiagnosticSpeedTestResult;
  type: "speedTest";
}

export interface DiagnosticBasicInfo {
  localIPv4: string;
  localIPv6: string;
  networkType: string;
}

export interface DiagnosticAnalyzeInfo {
  analyzeResult: string;
  dnsProblem: Record<string, unknown>;
  errType: string;
  errValue: string;
  hasProblem: boolean;
}

export interface DiagnosticFinishedResult {
  analyzeInfo: DiagnosticAnalyzeInfo;
  basicInfo: DiagnosticBasicInfo;
  diagnoseId: string;
  diagnoseInfo: Record<string, DiagnosticDomainResult>;
  httpdnsAvailable: boolean;
  inProxy: boolean;
  ipv4Available: boolean;
  ipv6Available: boolean;
  refer: string;
  restricted: boolean;
  speedAvgDownApp: number;
  speedAvgDownGlobal: number;
  unreachable: boolean;
  usetime: number;
  vpn: boolean;
}

export interface DiagnosticFinishedEvent {
  result: DiagnosticFinishedResult;
  type: "finished";
}

export type DiagnosticEvent =
  | DiagnosticProgressEvent
  | DiagnosticDomainTaskEvent
  | DiagnosticSpeedTestEvent
  | DiagnosticFinishedEvent;

/** Normalized per-domain options extracted from the params. */
export interface DiagnosticDomainSpec {
  hostname: string;
  trouteStrategy: number;
}

export interface DiagnosticSystemInfo {
  basicInfo: DiagnosticBasicInfo;
  inProxy: boolean;
  vpn: boolean;
  unreachable: boolean;
  httpdnsAvailable: boolean;
  ipv4Available: boolean;
  ipv6Available: boolean;
  restricted: boolean;
}

/** Injected probes, so the runner stays testable without touching the OS. */
export interface DiagnosticDependencies {
  now(): number;
  checkOnline(): boolean;
  collectSystemInfo(): Promise<DiagnosticSystemInfo>;
  resolveDomain(hostname: string, signal: AbortSignal): Promise<string[]>;
  pingAddress(address: string, signal: AbortSignal): Promise<string | null>;
  tracerouteAddress(address: string, signal: AbortSignal): Promise<string[]>;
  measureDownload(url: string, signal: AbortSignal): Promise<{ bytesPerSecond: number }>;
  /** Probe the network for a captive portal / login-required portal. */
  detectRestricted(signal: AbortSignal): Promise<boolean>;
}
