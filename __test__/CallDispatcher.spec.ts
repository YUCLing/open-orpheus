import { describe, expect, it, vi } from "vitest";

import CallDispatcher, {
  type Callback,
  type CallbackLifetimeTracker,
} from "@shared/CallDispatcher";

class FakeCallbackLifetimeTracker implements CallbackLifetimeTracker {
  private readonly entries = new Map<object, () => void>();

  track(target: object, onReleased: () => void): () => void {
    this.entries.set(target, onReleased);
    return () => {
      if (this.entries.get(target) === onReleased) this.entries.delete(target);
    };
  }

  get pendingCount(): number {
    return this.entries.size;
  }

  release(target: object): boolean {
    const onReleased = this.entries.get(target);
    if (!onReleased) return false;
    this.entries.delete(target);
    onReleased();
    return true;
  }
}

describe("CallDispatcher", () => {
  it("forwards an array result to the callback as separate arguments", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("sum", (a, b) => [Number(a) + Number(b)]);

    const callback = vi.fn();
    await dispatcher.dispatch("sum", callback, 1, 2);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(3);
  });

  it("calls the callback with no arguments for a void handler", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("ping", () => undefined);

    const callback = vi.fn();
    await dispatcher.dispatch("ping", callback);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith();
  });

  it("ignores non-array results", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("now", () => "not an array" as never);

    const callback = vi.fn();
    await dispatcher.dispatch("now", callback);

    expect(callback).toHaveBeenCalledWith();
  });

  it("awaits asynchronous handlers", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("later", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return ["done"];
    });

    const callback = vi.fn();
    await dispatcher.dispatch("later", callback);

    expect(callback).toHaveBeenCalledWith("done");
  });

  it("returns false and leaves the callback untouched for unknown commands", async () => {
    const dispatcher = new CallDispatcher();
    const callback = vi.fn();

    await expect(dispatcher.dispatch("nope", callback)).resolves.toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });

  it("registers many handlers at once", async () => {
    const dispatcher = new CallDispatcher();
    const calls: string[] = [];
    dispatcher.registerHandlers({
      a: () => {
        calls.push("a");
      },
      b: () => {
        calls.push("b");
      },
    });

    const a = vi.fn();
    const b = vi.fn();
    await dispatcher.dispatch("a", a);
    await dispatcher.dispatch("b", b);

    expect(calls).toEqual(["a", "b"]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("lets a later registration override an earlier one", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("x", () => ["first"]);
    dispatcher.registerHandler("x", () => ["second"]);

    const callback = vi.fn();
    await dispatcher.dispatch("x", callback);

    expect(callback).toHaveBeenCalledWith("second");
  });

  it("prefers a callback handler over a plain handler", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    dispatcher.registerHandler("cmd", () => ["plain"]);
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("cmd", (callback, arg) => {
      forwarded = callback;
      callback("streamed", arg);
    });

    const callback = vi.fn();
    const pending = dispatcher.dispatch("cmd", callback, 7);

    expect(callback).toHaveBeenCalledWith("streamed", 7);
    expect(dispatcher.hasCallbackHandler("cmd")).toBe(true);
    tracker.release(forwarded!);
    await expect(pending).resolves.toBeUndefined();
  });

  it("supports asynchronous callback handlers and keeps the stream open after they settle", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("cmd", async (callback) => {
      forwarded = callback;
      await Promise.resolve();
      callback("async");
    });

    const callback = vi.fn();
    const pending = dispatcher.dispatch("cmd", callback);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(callback).toHaveBeenCalledWith("async"));
    expect(settled).toBe(false);
    expect(tracker.pendingCount).toBe(1);

    expect(tracker.release(forwarded!)).toBe(true);
    await expect(pending).resolves.toBeUndefined();
  });

  it("forwards callbacks invoked after a synchronous handler returns", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("cmd", (callback) => {
      forwarded = callback;
    });

    const callback = vi.fn();
    const pending = dispatcher.dispatch("cmd", callback);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    expect(callback).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    forwarded!("late");
    expect(callback).toHaveBeenCalledWith("late");

    expect(tracker.release(forwarded!)).toBe(true);
    await expect(pending).resolves.toBeUndefined();
  });

  it("finishes the stream early when the handler calls callback.done()", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    let forwarded: Callback | undefined;
    dispatcher.registerCallbackHandler("cmd", (callback) => {
      forwarded = callback;
      callback("first");
      callback.done();
    });

    const callback = vi.fn();
    const pending = dispatcher.dispatch("cmd", callback);

    await expect(pending).resolves.toBeUndefined();
    expect(callback).toHaveBeenCalledWith("first");
    expect(tracker.pendingCount).toBe(0);

    forwarded!("late");
    forwarded!.done();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("ignores callback.done() after the stream already failed", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    let forwarded: Callback | undefined;
    dispatcher.registerCallbackHandler("boom", (callback) => {
      forwarded = callback;
      throw new Error("boom");
    });

    const pending = dispatcher.dispatch("boom", vi.fn());
    await expect(pending).rejects.toThrow("boom");
    expect(tracker.pendingCount).toBe(0);

    expect(() => forwarded!.done()).not.toThrow();
  });

  it("rejects and stops forwarding when an asynchronous handler rejects", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    let forwarded: ((...args: unknown[]) => void) | undefined;
    dispatcher.registerCallbackHandler("boom", async (callback) => {
      forwarded = callback;
      await Promise.resolve();
      throw new Error("stream failed");
    });

    const callback = vi.fn();
    const pending = dispatcher.dispatch("boom", callback);
    await expect(pending).rejects.toThrow("stream failed");
    expect(tracker.pendingCount).toBe(0);

    forwarded!("late");
    expect(callback).not.toHaveBeenCalled();
  });

  it("rejects and unregisters when a callback handler throws synchronously", async () => {
    const tracker = new FakeCallbackLifetimeTracker();
    const dispatcher = new CallDispatcher(tracker);
    dispatcher.registerCallbackHandler("boom", () => {
      throw new Error("sync failed");
    });

    const pending = dispatcher.dispatch("boom", vi.fn());
    await expect(pending).rejects.toThrow("sync failed");
    expect(tracker.pendingCount).toBe(0);
  });

  it("reports whether a command has a callback handler", () => {
    const dispatcher = new CallDispatcher(new FakeCallbackLifetimeTracker());
    expect(dispatcher.hasCallbackHandler("missing")).toBe(false);
    dispatcher.registerHandler("plain", () => undefined);
    expect(dispatcher.hasCallbackHandler("plain")).toBe(false);
    dispatcher.registerCallbackHandler("cb", () => undefined);
    expect(dispatcher.hasCallbackHandler("cb")).toBe(true);
  });

  it("propagates errors thrown by handlers", async () => {
    const dispatcher = new CallDispatcher();
    dispatcher.registerHandler("boom", () => {
      throw new Error("handler exploded");
    });

    await expect(dispatcher.dispatch("boom", vi.fn())).rejects.toThrow("handler exploded");
  });

  it("does not mistake inherited object properties for handlers", async () => {
    const dispatcher = new CallDispatcher();

    await expect(dispatcher.dispatch("toString", vi.fn())).resolves.toBe(false);
  });
});
