import type { IpcMainInvokeEvent } from "electron";

import type { Callback } from "@shared/CallDispatcher";

import { createDefaultDependencies } from "./defaults";
import { runDiagnostic } from "./runner";
import type { NetworkDiagnosticParams } from "./types";

const activeRuns = new Map<number, AbortController>();

/**
 * Run one `network.diagnostic` stream.
 *
 * Starting a new diagnostic from the same `WebContents` aborts the previous
 * run, and destroying the sender aborts the active run so no probes, child
 * processes, or timers keep running after the window is gone. Each callback
 * receives one protocol payload object (`progress`, `domainTask`, `speedTest`,
 * or `finished`).
 *
 * The callback stream is closed explicitly with `callback.done()`. Without it
 * `CallDispatcher` would only notice the handler had returned once the callback
 * is garbage collected, so the main process would delay `channel.callDone`
 * and the renderer would keep the callback registered.
 */
export async function handleNetworkDiagnostic(
  callback: Callback,
  event: IpcMainInvokeEvent,
  params: NetworkDiagnosticParams | undefined
): Promise<void> {
  const sender = event.sender;
  const senderId = sender.id;

  const previous = activeRuns.get(senderId);
  if (previous) previous.abort(new Error("Network diagnostic superseded by a newer run"));
  const controller = new AbortController();
  activeRuns.set(senderId, controller);

  const detach = (): void => {
    sender.removeListener("destroyed", onDestroyed);
    if (activeRuns.get(senderId) === controller) activeRuns.delete(senderId);
  };
  const onDestroyed = (): void => {
    controller.abort(new Error("Network diagnostic sender was destroyed"));
    detach();
  };
  sender.once("destroyed", onDestroyed);

  try {
    await runDiagnostic({
      params,
      emit: (payload) => {
        if (!controller.signal.aborted) callback(payload);
      },
      signal: controller.signal,
      dependencies: createDefaultDependencies(),
    });
    // Completion and cancellation resolve the run; only then close the stream
    // explicitly. A rejection must reach `CallDispatcher`, whose stream failure
    // path closes with an error; calling `done()` here would resolve the stream
    // first and swallow the failure.
    callback.done();
  } finally {
    detach();
  }
}
