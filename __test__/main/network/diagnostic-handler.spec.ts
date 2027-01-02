import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DiagnosticEvent,
  DiagnosticDependencies,
  NetworkDiagnosticParams,
} from "@main/network/diagnostic/types";

const hoisted = vi.hoisted(() => ({
  dependencies: undefined as DiagnosticDependencies | undefined,
  runDiagnostic: vi.fn(),
}));

vi.mock("@main/network/diagnostic/defaults", () => ({
  createDefaultDependencies: () => hoisted.dependencies,
}));
vi.mock("@main/network/diagnostic/runner", () => ({
  runDiagnostic: hoisted.runDiagnostic,
}));

import type { Callback } from "@shared/CallDispatcher";
import { handleNetworkDiagnostic } from "@main/network/diagnostic";
import { dispatcher, registerCallbackHandler } from "@main/calls";

class FakeSender extends EventEmitter {
  id = 1;
}

function fakeCallback() {
  const done = vi.fn();
  const callback = vi.fn() as unknown as Callback;
  callback.done = done;
  return { callback, done };
}

function loadHandler() {
  registerCallbackHandler<[NetworkDiagnosticParams | undefined]>(
    "network.diagnostic.test",
    (callback, event, params) => handleNetworkDiagnostic(callback, event, params)
  );
}

function fakeDeps(overrides: Partial<DiagnosticDependencies> = {}): DiagnosticDependencies {
  return {
    now: () => 0,
    checkOnline: () => true,
    collectSystemInfo: async () => ({
      basicInfo: { localIPv4: "", localIPv6: "", networkType: "UNKNOWN" },
      inProxy: false,
      vpn: false,
      unreachable: false,
      httpdnsAvailable: false,
      ipv4Available: false,
      ipv6Available: false,
      restricted: false,
    }),
    resolveDomain: async () => [],
    pingAddress: async () => null,
    tracerouteAddress: async () => [],
    measureDownload: async () => ({ bytesPerSecond: 0 }),
    detectRestricted: async () => false,
    ...overrides,
  };
}

beforeEach(() => {
  hoisted.dependencies = fakeDeps();
  hoisted.runDiagnostic.mockReset();
  loadHandler();
});

describe("handleNetworkDiagnostic", () => {
  it("forwards emitted events to the callback and resolves on finish", async () => {
    const events: DiagnosticEvent[] = [];
    hoisted.runDiagnostic.mockImplementation(
      async ({ emit, params }: { emit: (event: DiagnosticEvent) => void; params: unknown }) => {
        const payload = {
          result: {
            currentTask: { taskType: "Domains" },
            taskProgress: {
              NetConnect: { finished: true, progress: 1 },
              NetAuth: { finished: true, progress: 1 },
              NetProxy: { finished: true, progress: 1 },
              Domains: { finished: false, progress: 0.5 },
            },
            totalProgress: { finished: false, progress: 0.5 },
          },
          type: "progress",
        } as DiagnosticEvent;
        emit(payload);
        return { result: params, type: "finished" } as never;
      }
    );
    const sender = new FakeSender();
    const { callback, done } = fakeCallback();
    await handleNetworkDiagnostic(callback, { sender } as never, { global: {} });
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ type: "progress" }));
    expect(done).toHaveBeenCalledTimes(1);
    expect(hoisted.runDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { global: {} },
        signal: expect.any(AbortSignal),
        dependencies: hoisted.dependencies,
      })
    );
    expect(events).toEqual([]);
  });

  it("propagates run failures without closing the callback stream first", async () => {
    const failure = Object.assign(new Error("ERR_NO_ICMP_PERMISSION: denied"), {
      code: "ERR_NO_ICMP_PERMISSION",
    });
    hoisted.runDiagnostic.mockRejectedValue(failure);
    const sender = new FakeSender();
    const { callback, done } = fakeCallback();
    await expect(handleNetworkDiagnostic(callback, { sender } as never, {})).rejects.toBe(failure);
    expect(callback).not.toHaveBeenCalled();
    // The stream belongs to the dispatcher on failure: resolving it here would
    // swallow the error before the dispatcher can call stream.fail().
    expect(done).not.toHaveBeenCalled();
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("surfaces a native probe failure through dispatcher.dispatch()", async () => {
    const failure = Object.assign(new Error("ERR_NO_ICMP_PERMISSION: denied"), {
      code: "ERR_NO_ICMP_PERMISSION",
    });
    hoisted.runDiagnostic.mockRejectedValue(failure);
    const sender = new FakeSender();
    const callback = vi.fn();
    await expect(
      dispatcher.dispatch("network.diagnostic.test", callback, { sender } as never, {})
    ).rejects.toBe(failure);
    expect(callback).not.toHaveBeenCalled();
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("aborts the previous run when the same sender starts a new diagnostic", async () => {
    const signals: AbortSignal[] = [];
    let resolveFirst!: () => void;
    hoisted.runDiagnostic.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 1) {
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return null;
      }
      return { result: {}, type: "finished" } as never;
    });
    const sender = new FakeSender();
    const { callback } = fakeCallback();
    const first = handleNetworkDiagnostic(callback, { sender } as never, {});
    await Promise.resolve();
    const second = handleNetworkDiagnostic(callback, { sender } as never, {});
    await Promise.resolve();
    expect(signals[0]!.aborted).toBe(true);
    resolveFirst();
    await Promise.all([first, second]);
    expect(signals[1]!.aborted).toBe(false);
  });

  it("aborts the active run and stops emitting when the sender is destroyed", async () => {
    let capturedSignal: AbortSignal | undefined;
    hoisted.runDiagnostic.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
      capturedSignal = signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return null;
    });
    const sender = new FakeSender();
    const { callback, done } = fakeCallback();
    const run = handleNetworkDiagnostic(callback, { sender } as never, {});
    await Promise.resolve();
    sender.emit("destroyed");
    await run;
    expect(capturedSignal!.aborted).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    // Cancellation still closes the stream so the renderer releases the callback.
    expect(done).toHaveBeenCalledTimes(1);
    // Listener is removed, so destroying twice is harmless.
    expect(sender.listenerCount("destroyed")).toBe(0);
  });
});
