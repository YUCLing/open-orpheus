import { afterEach, describe, expect, it, vi } from "vitest";

import { disposeOnPageHide } from "@preload/transports/unload";

function installWindowStub() {
  const listeners = new Set<(event: { persisted: boolean }) => void>();
  const fakeWindow = {
    addEventListener: vi.fn((type: string, listener: (event: { persisted: boolean }) => void) => {
      if (type === "pagehide") listeners.add(listener);
    }),
    removeEventListener: vi.fn(
      (type: string, listener: (event: { persisted: boolean }) => void) => {
        if (type === "pagehide") listeners.delete(listener);
      }
    ),
  };
  vi.stubGlobal("window", fakeWindow);
  return {
    hide(persisted: boolean) {
      for (const listener of listeners) listener({ persisted });
    },
    listeners,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("disposeOnPageHide", () => {
  it("disposes on a real page hide and ignores bfcache hides", () => {
    const stub = installWindowStub();
    const dispose = vi.fn();
    const remove = disposeOnPageHide({ dispose });

    stub.hide(true);
    expect(dispose).not.toHaveBeenCalled();

    stub.hide(false);
    expect(dispose).toHaveBeenCalledOnce();

    remove();
    stub.hide(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(stub.listeners.size).toBe(0);
  });
});
