import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeWindow } from "../../../helpers/fakeWindow";

// The stores need a native sqlite database, so they are faked here.
vi.mock("@main/bridge/window", async () => {
  const { fakeMount } = await import("../../../helpers/fakeWindow");
  return { mountIpcHandlers: fakeMount };
});

const hoisted = vi.hoisted(() => {
  const fakeStore = () => ({
    get: vi.fn(async (key: unknown) => `value:${String(key)}`),
    set: vi.fn(async () => true),
    setMany: vi.fn(async () => [true, false]),
    delete: vi.fn(async () => true),
    deleteMany: vi.fn(async () => [true]),
  });
  return { settings: fakeStore(), userdata: fakeStore() };
});

vi.mock("@main/settings", async () => {
  const Emittery = (await import("emittery")).default;
  return { kv: hoisted.settings, events: new Emittery() };
});

vi.mock("@main/userdata", async () => {
  const Emittery = (await import("emittery")).default;
  return { kv: hoisted.userdata, events: new Emittery() };
});

import { registerSettingsHandlers, registerUserdataHandlers } from "@main/bridge/modules/stores";
import { events as settingsEvents, kv as settings } from "@main/settings";
import { events as userdataEvents, kv as userdata } from "@main/userdata";

/** Emittery notifies listeners from a microtask, so drain the queue first. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("registerSettingsHandlers", () => {
  it("mounts only the settings prefix", () => {
    const win = createFakeWindow();
    registerSettingsHandlers(win.wnd);

    expect(() => win.invoke("userdata.get", "sample.key")).toThrow(
      "No handler registered for userdata.get"
    );
  });

  it("delegates every command to the settings store", async () => {
    const win = createFakeWindow();
    registerSettingsHandlers(win.wnd);

    await expect(win.invoke("settings.get", "proxy")).resolves.toBe("value:proxy");
    await expect(win.invoke("settings.set", "proxy", "http://a")).resolves.toBe(true);
    await expect(win.invoke("settings.setMany", [{ key: "a", value: 1 }])).resolves.toEqual([
      true,
      false,
    ]);
    await expect(win.invoke("settings.delete", "proxy")).resolves.toBe(true);
    await expect(win.invoke("settings.deleteMany", ["a"])).resolves.toEqual([true]);

    expect(settings.get).toHaveBeenCalledWith("proxy");
    expect(settings.set).toHaveBeenCalledWith("proxy", "http://a");
    expect(settings.setMany).toHaveBeenCalledWith([{ key: "a", value: 1 }]);
    expect(settings.delete).toHaveBeenCalledWith("proxy");
    expect(settings.deleteMany).toHaveBeenCalledWith(["a"]);
    expect(userdata.get).not.toHaveBeenCalled();
  });

  it("forwards store changes and deletions to the renderer", async () => {
    const win = createFakeWindow();
    registerSettingsHandlers(win.wnd);

    void settingsEvents.emit("change", { key: "proxy", value: "http://a" });
    void settingsEvents.emit("delete", { key: "proxy" });
    await flush();

    expect(win.send).toHaveBeenCalledWith("settings.change", "proxy", "http://a");
    expect(win.send).toHaveBeenCalledWith("settings.delete", "proxy");
  });

  it("stops forwarding once the window is closed", async () => {
    const win = createFakeWindow();
    registerSettingsHandlers(win.wnd);

    win.close();
    void settingsEvents.emit("change", { key: "proxy", value: 1 });
    void settingsEvents.emit("delete", { key: "proxy" });
    await flush();

    expect(win.send).not.toHaveBeenCalled();
  });
});

describe("registerUserdataHandlers", () => {
  it("mounts only the userdata prefix", () => {
    const win = createFakeWindow();
    registerUserdataHandlers(win.wnd);

    expect(() => win.invoke("settings.get", "proxy")).toThrow(
      "No handler registered for settings.get"
    );
  });

  it("delegates every command to the userdata store", async () => {
    const win = createFakeWindow();
    registerUserdataHandlers(win.wnd);

    await expect(win.invoke("userdata.get", "sample.key")).resolves.toBe("value:sample.key");
    await expect(win.invoke("userdata.set", "sample.key", "value")).resolves.toBe(true);
    await expect(
      win.invoke("userdata.setMany", [{ key: "sample.key", value: "value" }])
    ).resolves.toEqual([true, false]);
    await expect(win.invoke("userdata.delete", "sample.key")).resolves.toBe(true);
    await expect(win.invoke("userdata.deleteMany", ["sample.key"])).resolves.toEqual([true]);

    expect(userdata.get).toHaveBeenCalledWith("sample.key");
    expect(userdata.set).toHaveBeenCalledWith("sample.key", "value");
    expect(userdata.setMany).toHaveBeenCalledWith([{ key: "sample.key", value: "value" }]);
    expect(userdata.delete).toHaveBeenCalledWith("sample.key");
    expect(userdata.deleteMany).toHaveBeenCalledWith(["sample.key"]);
    expect(settings.get).not.toHaveBeenCalled();
  });

  it("forwards store changes and deletions to the renderer", async () => {
    const win = createFakeWindow();
    registerUserdataHandlers(win.wnd);

    void userdataEvents.emit("change", { key: "sample.key", value: "value" });
    void userdataEvents.emit("delete", { key: "sample.key" });
    await flush();

    expect(win.send).toHaveBeenCalledWith("userdata.change", "sample.key", "value");
    expect(win.send).toHaveBeenCalledWith("userdata.delete", "sample.key");
  });

  it("stops forwarding once the window is closed", async () => {
    const win = createFakeWindow();
    registerUserdataHandlers(win.wnd);

    win.close();
    void userdataEvents.emit("change", { key: "sample.key", value: "value" });
    void userdataEvents.emit("delete", { key: "sample.key" });
    await flush();

    expect(win.send).not.toHaveBeenCalled();
  });
});
