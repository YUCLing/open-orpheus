import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const released = new Map<object, () => void>();

  return {
    handlers,
    released,
    ipcMain: {
      handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      }),
      on: vi.fn(),
    },
  };
});

vi.mock("electron", () => ({ ipcMain: hoisted.ipcMain }));
vi.mock("../../src/main/calls/index", () => ({}));
vi.mock("../../src/main/calls", async () => {
  const { default: CallDispatcher } = await import("@shared/CallDispatcher");
  const dispatcher = new CallDispatcher({
    track(target, onReleased) {
      hoisted.released.set(target, onReleased);
      return () => {
        hoisted.released.delete(target);
      };
    },
  });
  return {
    dispatcher,
    registerCallHandler(cmd: string, handler: (...args: unknown[]) => unknown) {
      dispatcher.registerHandler(cmd, handler as never);
    },
    registerCallbackHandler(cmd: string, handler: (...args: unknown[]) => unknown) {
      dispatcher.registerCallbackHandler(cmd, handler as never);
    },
  };
});

import { CHANNEL_CALL_CALLBACK, CHANNEL_CALL_DONE, CHANNEL_CALL_STREAM } from "@shared/channel";
import { dispatcher } from "../../src/main/calls";
import "../../src/main/channel";

function fakeSender() {
  const send = vi.fn();
  return {
    sender: { isDestroyed: () => false, send },
    send,
  };
}

function releaseCallback(target: object): void {
  const onReleased = hoisted.released.get(target);
  if (!onReleased) throw new Error("Callback was not tracked");
  hoisted.released.delete(target);
  onReleased();
}

describe("channel callback streams", () => {
  it("forwards every callback invocation and sends done after release", async () => {
    const { sender, send } = fakeSender();
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("test.stream", (callback, _event, first, second) => {
      forwarded = callback;
      callback(first);
      callback(second);
    });

    const result = await hoisted.handlers.get(CHANNEL_CALL_STREAM)!(
      { sender },
      "s1",
      "test.stream",
      "a",
      "b"
    );

    expect(result).toEqual({ kind: "stream" });
    expect(send.mock.calls).toEqual([
      [CHANNEL_CALL_CALLBACK, "s1", ["a"]],
      [CHANNEL_CALL_CALLBACK, "s1", ["b"]],
    ]);

    releaseCallback(forwarded!);
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(CHANNEL_CALL_DONE, "s1"));
    expect(send.mock.calls).toEqual([
      [CHANNEL_CALL_CALLBACK, "s1", ["a"]],
      [CHANNEL_CALL_CALLBACK, "s1", ["b"]],
      [CHANNEL_CALL_DONE, "s1"],
    ]);
  });

  it("suppresses later callbacks when the sender is destroyed", async () => {
    const errorSender = { isDestroyed: () => true, send: vi.fn() };
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("test.destroyed", (callback) => {
      forwarded = callback;
      callback("ignored");
    });

    await hoisted.handlers.get(CHANNEL_CALL_STREAM)!(
      { sender: errorSender },
      "s5",
      "test.destroyed"
    );
    forwarded!("after-destroyed");

    expect(errorSender.send).not.toHaveBeenCalled();
  });

  it("sends done with an error when a callback handler rejects", async () => {
    const { sender, send } = fakeSender();
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("test.fail", async (callback) => {
      forwarded = callback;
      callback("before");
      await Promise.resolve();
      throw new Error("stream failed");
    });

    await hoisted.handlers.get(CHANNEL_CALL_STREAM)!({ sender }, "s2", "test.fail");

    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith(CHANNEL_CALL_DONE, "s2", {
        name: "Error",
        message: "stream failed",
      })
    );
    expect(send.mock.calls[0]).toEqual([CHANNEL_CALL_CALLBACK, "s2", ["before"]]);

    forwarded!("late");
    expect(send.mock.calls).toHaveLength(2);
  });

  it("returns a plain handler result through the stream request", async () => {
    const { sender } = fakeSender();
    const event = { sender };
    dispatcher.registerHandler("test.add", (ev, left, right) => [ev, Number(left) + Number(right)]);

    const result = await hoisted.handlers.get(CHANNEL_CALL_STREAM)!(event, "s3", "test.add", 1, 2);

    expect(result).toEqual({ kind: "result", args: [event, 3] });
  });

  it("returns false for an unknown command", async () => {
    const { sender } = fakeSender();
    await expect(
      hoisted.handlers.get(CHANNEL_CALL_STREAM)!({ sender }, "s4", "test.missing")
    ).resolves.toBe(false);
  });

  it("rejects a callback-handler command invoked through legacy channel.call", async () => {
    const { sender } = fakeSender();
    dispatcher.registerCallbackHandler("test.legacyCallback", () => undefined);

    await expect(
      hoisted.handlers.get("channel.call")!({ sender }, "test.legacyCallback")
    ).rejects.toThrow("Callback command requires channel.callStream");
  });
});
