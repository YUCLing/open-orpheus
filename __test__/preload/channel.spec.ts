import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    expose: vi.fn(),
    invoke: vi.fn(),
    sendSync: vi.fn(),
    listeners,
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      listeners.set(channel, listener);
    },
  };
});

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: hoisted.expose },
  ipcRenderer: {
    on: hoisted.on,
    invoke: hoisted.invoke,
    sendSync: hoisted.sendSync,
  },
}));

import { CHANNEL_CALL_CALLBACK, CHANNEL_CALL_DONE, CHANNEL_CALL_STREAM } from "@shared/channel";

interface ExposedChannel {
  call(command: string, callback: (...args: unknown[]) => void, params: unknown[]): Promise<void>;
}

async function loadChannel(): Promise<ExposedChannel> {
  await import("../../src/preload/channel");
  const exposed = hoisted.expose.mock.calls.find(([name]) => name === "channel")?.[1];
  if (!exposed) throw new Error("window.channel was not exposed");
  return exposed as ExposedChannel;
}

beforeEach(() => {
  vi.resetModules();
  hoisted.expose.mockClear();
  hoisted.invoke.mockReset();
  hoisted.listeners.clear();
});

describe("preload channel callback streams", () => {
  it("delivers every callback event until done", async () => {
    const channel = await loadChannel();
    hoisted.invoke.mockResolvedValue({ kind: "stream" });
    const callback = vi.fn();

    await channel.call("test.stream", callback, ["x"]);

    expect(hoisted.invoke).toHaveBeenCalledWith(
      CHANNEL_CALL_STREAM,
      expect.any(String),
      "test.stream",
      "x"
    );
    const id = hoisted.invoke.mock.calls[0][1] as string;
    const onCallback = hoisted.listeners.get(CHANNEL_CALL_CALLBACK)!;
    const onDone = hoisted.listeners.get(CHANNEL_CALL_DONE)!;

    onCallback({}, id, ["one"]);
    onCallback({}, id, ["two"]);
    expect(callback.mock.calls).toEqual([["one"], ["two"]]);

    onDone({}, id);
    onCallback({}, id, ["after-done"]);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("keeps delivering after a renderer callback throws", async () => {
    const channel = await loadChannel();
    hoisted.invoke.mockResolvedValue({ kind: "stream" });
    const callback = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("callback failed");
      })
      .mockImplementationOnce(() => undefined);

    await channel.call("test.stream", callback, []);
    const id = hoisted.invoke.mock.calls[0][1] as string;
    const onCallback = hoisted.listeners.get(CHANNEL_CALL_CALLBACK)!;

    expect(() => onCallback({}, id, ["one"])).not.toThrow();
    onCallback({}, id, ["two"]);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("invokes the callback once for a plain handler result", async () => {
    const channel = await loadChannel();
    hoisted.invoke.mockResolvedValue({ kind: "result", args: ["plain"] });
    const callback = vi.fn();

    await channel.call("test.plain", callback, []);

    expect(callback).toHaveBeenCalledWith("plain");
    const id = hoisted.invoke.mock.calls[0][1] as string;
    hoisted.listeners.get(CHANNEL_CALL_CALLBACK)!({}, id, ["late"]);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("warns for an unknown command without invoking the callback", async () => {
    const channel = await loadChannel();
    hoisted.invoke.mockResolvedValue(false);
    const callback = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await channel.call("test.missing", callback, []);

    expect(callback).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("cleans up and propagates when the stream request fails", async () => {
    const channel = await loadChannel();
    hoisted.invoke.mockRejectedValue(new Error("ipc failed"));

    await expect(channel.call("test.stream", vi.fn(), [])).rejects.toThrow("ipc failed");
  });
});
