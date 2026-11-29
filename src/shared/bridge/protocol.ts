/**
 * Wire protocol for the Open Orpheus bridge.
 *
 * A frame is a data-only message that can cross a process boundary
 * (`ipcRenderer`/`ipcMain`), a context boundary (`contextBridge`) or an
 * in-memory test transport. Everything is correlated by numeric ids that are
 * owned by the hop that generated them, so relays never need global ids.
 */

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly data?: unknown;
}

export type Result =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: SerializedError };

export type Frame =
  | {
      readonly t: "req";
      readonly id: number;
      /** Preload document identity; lets the main side reset stale state on reload. */
      readonly session?: string;
      readonly route: string;
      readonly args: unknown[];
      readonly chain: readonly string[];
    }
  | {
      readonly t: "sub";
      readonly id: number;
      /** Preload document identity; lets the main side reset stale state on reload. */
      readonly session?: string;
      readonly route: string;
      readonly chain: readonly string[];
    }
  | ({ readonly t: "res"; readonly id: number; readonly session?: string } & Result)
  | ({ readonly t: "sres"; readonly id: number; readonly session?: string } & DistributionResult)
  | {
      readonly t: "evt";
      readonly id: number;
      readonly session?: string;
      readonly payload: readonly unknown[];
    }
  | { readonly t: "unsub"; readonly id: number; readonly session?: string }
  | { readonly t: "cancel"; readonly id: number; readonly session?: string };

export type DistributionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: SerializedError };

export type RequestFrame = Extract<Frame, { t: "req" }>;
export type SubscribeFrame = Extract<Frame, { t: "sub" }>;
export type ResponseFrame = Extract<Frame, { t: "res" }>;
export type SubscribeResultFrame = Extract<Frame, { t: "sres" }>;
export type EventFrame = Extract<Frame, { t: "evt" }>;

export class BridgeError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(code: string, message: string, options: { data?: unknown; cause?: unknown } = {}) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.data = options.data;
    if (options.cause !== undefined) this.cause = options.cause;
  }

  toSerialized(): SerializedError {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      ...(this.data === undefined ? {} : { data: this.data }),
    };
  }

  static from(serialized: SerializedError | undefined): BridgeError {
    if (!serialized) return new BridgeError("UnknownError", "The bridge call failed");
    return new BridgeError(serialized.code ?? "RemoteError", serialized.message, {
      data: serialized.data,
    });
  }
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof BridgeError) return error.toSerialized();
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "Error", message: String(error) };
}

export function isBridgeError(error: unknown, code?: string): error is BridgeError {
  return error instanceof BridgeError && (code === undefined || error.code === code);
}
