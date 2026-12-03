import { expect, test } from "vitest";

import { getScFonts, getSystemFonts } from "../index";

test("can get system fonts", () => {
  expect(getSystemFonts().every((value) => typeof value === "string")).toBe(true);
});

test("lists fonts that can render Simplified Chinese", async () => {
  const fonts = await getScFonts();
  expect(Array.isArray(fonts)).toBe(true);
  expect(fonts.every((value) => typeof value === "string")).toBe(true);
});
