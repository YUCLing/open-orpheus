import { beforeEach, describe, expect, it, vi } from "vitest";

import { USERDATA } from "@shared/userdata";

const hoisted = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  return {
    values,
    kv: {
      get: vi.fn(async (key: string) => values.get(key)),
      set: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
        return true;
      }),
    },
  };
});

vi.mock("electron", () => ({ BrowserWindow: class {} }));
vi.mock("@main/window", () => ({ ManagedWindow: class {} }));
vi.mock("@main/bridge/window", () => ({ mountIpcHandlers: vi.fn() }));
vi.mock("@main/bridge/modules/stores", () => ({ registerUserdataHandlers: vi.fn() }));
vi.mock("@main/userdata", () => ({ kv: hoisted.kv }));

import { rememberColor } from "../../src/main/windows/color-picker";

const key = USERDATA.kColorPickerHistory;

beforeEach(() => {
  hoisted.values.clear();
  hoisted.kv.get.mockClear();
  hoisted.kv.set.mockClear();
});

describe("rememberColor", () => {
  it("puts the confirmed color first and drops an older duplicate", async () => {
    hoisted.values.set(key, ["#000000", "#ffffff"]);

    await expect(rememberColor("#ff0000")).resolves.toEqual(["#ff0000", "#000000", "#ffffff"]);
    await expect(rememberColor("#000000")).resolves.toEqual(["#000000", "#ff0000", "#ffffff"]);
  });

  it("keeps at most 30 colors, dropping the oldest", async () => {
    const history = Array.from(
      { length: 30 },
      (_, index) => `#${index.toString(16).padStart(6, "0")}` as const
    );
    hoisted.values.set(key, history);

    const next = await rememberColor("#abcdef");

    expect(next).toHaveLength(30);
    expect(next[0]).toBe("#abcdef");
    expect(next).not.toContain(history[29]);
  });

  it("does not lose colors when two windows confirm concurrently", async () => {
    await Promise.all([rememberColor("#111111"), rememberColor("#222222")]);

    await expect(hoisted.kv.get(key)).resolves.toEqual(["#222222", "#111111"]);
  });
});
