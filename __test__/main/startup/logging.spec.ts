import type Emittery from "emittery";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SETTINGS } from "@shared/settings";

const hoisted = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<unknown>>(),
  setAppLogToFile: vi.fn<(enabled: boolean) => void>(),
  events: null as unknown as Emittery,
}));

vi.mock("../../../src/main/logger", () => ({
  setAppLogToFile: hoisted.setAppLogToFile,
}));

vi.mock("../../../src/main/settings", async () => {
  const EmitteryModule = (await import("emittery")).default;
  const events = new EmitteryModule();
  hoisted.events = events;
  return { kv: { get: hoisted.get }, events };
});

import { initializeLogSettings } from "../../../src/main/startup/logging";

/** Emittery notifies listeners from a microtask, so drain the queue first. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.get.mockReset();
  hoisted.events.clearListeners();
});

describe("initializeLogSettings", () => {
  it("applies the stored value and follows changes", async () => {
    hoisted.get.mockResolvedValue(true);
    await initializeLogSettings();
    expect(hoisted.setAppLogToFile).toHaveBeenLastCalledWith(true);

    void hoisted.events.emit("change", { key: SETTINGS.kAppLogToFile, value: false });
    await flush();
    expect(hoisted.setAppLogToFile).toHaveBeenLastCalledWith(false);
  });

  it("restores the default when the setting is deleted", async () => {
    hoisted.get.mockResolvedValue(true);
    await initializeLogSettings();
    hoisted.setAppLogToFile.mockClear();

    void hoisted.events.emit("delete", { key: SETTINGS.kAppLogToFile });
    await flush();
    expect(hoisted.setAppLogToFile).toHaveBeenCalledTimes(1);
    expect(hoisted.setAppLogToFile).toHaveBeenCalledWith(false);
  });

  it("ignores changes and deletions of other settings", async () => {
    hoisted.get.mockResolvedValue(true);
    await initializeLogSettings();
    hoisted.setAppLogToFile.mockClear();

    void hoisted.events.emit("change", { key: SETTINGS.kProxy, value: "http://proxy" });
    void hoisted.events.emit("delete", { key: SETTINGS.kProxy });
    await flush();
    expect(hoisted.setAppLogToFile).not.toHaveBeenCalled();
  });
});
