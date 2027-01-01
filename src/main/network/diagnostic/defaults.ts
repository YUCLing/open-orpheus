import type { Readable } from "node:stream";

import { net } from "electron";

import { client } from "@main/request";

import {
  detectRestricted,
  measureDownload,
  pingAddress,
  resolveDomain,
  tracerouteAddress,
} from "./probes";
import type { ProbeRuntime } from "./probes";
import { collectSystemInfo } from "./system";
import type { DiagnosticDependencies } from "./types";

/** Production probes: Electron reachability, native ICMP, and got streams. */
export function createDefaultDependencies(runtime: ProbeRuntime = {}): DiagnosticDependencies {
  return {
    now: runtime.now ?? Date.now,
    checkOnline: () => {
      try {
        return net.isOnline();
      } catch {
        return true;
      }
    },
    collectSystemInfo,
    resolveDomain: (hostname, signal) => resolveDomain(hostname, signal, runtime),
    pingAddress: (address, signal) => pingAddress(address, signal, runtime),
    tracerouteAddress: (address, signal) => tracerouteAddress(address, signal, runtime),
    measureDownload: (url, signal) => {
      const probeRuntime: ProbeRuntime = {
        ...runtime,
        openStream:
          runtime.openStream ??
          (async (target, options) => {
            const request = client.stream(target, {
              signal: options.signal,
              retry: { limit: 0 },
              throwHttpErrors: false,
            }) as unknown as Readable & {
              once(event: "response", listener: (response: { statusCode: number }) => void): void;
              once(event: "error", listener: (error: unknown) => void): void;
              off(event: "error", listener: (error: unknown) => void): void;
            };
            const status = await new Promise<number>((resolve, reject) => {
              const onError = (error: unknown): void => reject(error);
              request.once("response", (response) => {
                request.off("error", onError);
                resolve(response.statusCode);
              });
              request.once("error", onError);
            });
            return { stream: request, status };
          }),
      };
      return measureDownload(url, signal, probeRuntime);
    },
    detectRestricted: (signal) => {
      const probeRuntime: ProbeRuntime = {
        ...runtime,
        captiveProbe:
          runtime.captiveProbe ??
          (async (target, options) => {
            const response = await client(target, {
              signal: options.signal,
              retry: { limit: 0 },
              throwHttpErrors: false,
              followRedirect: false,
              timeout: { request: options.timeoutMs },
            });
            return { status: response.statusCode };
          }),
      };
      return detectRestricted(signal, probeRuntime);
    },
  };
}
