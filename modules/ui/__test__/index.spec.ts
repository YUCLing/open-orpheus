import { expect, test } from "vitest";

import { getSystemFonts } from "../index";

test("can get system fonts", () => {
  expect(getSystemFonts().every((value) => typeof value === "string")).toBe(true);
});
