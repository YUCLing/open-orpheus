import { expect, test } from "vitest";

test("module can load", async () => {
  const window = await import("../index");
  expect(typeof window.dragWindow).toBe("function");
  expect(typeof window.setWindowAsBackground).toBe("function");
  expect(typeof window.getUniqueDisplayId).toBe("function");
});
