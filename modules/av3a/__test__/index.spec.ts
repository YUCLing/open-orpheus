import os from "node:os";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test } from "vitest";

import { Av3AM4ADecoder } from "../index";

test("exports the decoder class", () => {
  expect(typeof Av3AM4ADecoder).toBe("function");
});

test("reports a missing file", () => {
  expect(() => new Av3AM4ADecoder(resolve(os.tmpdir(), "open-orpheus-av3a-missing.m4a"))).toThrow(
    /cannot open/
  );
});

test("rejects a file that is not an M4A/AV3A container", () => {
  const invalid = resolve(os.tmpdir(), "open-orpheus-av3a-invalid.m4a");
  writeFileSync(invalid, Buffer.from("this is not an mp4 file at all"));
  try {
    expect(() => new Av3AM4ADecoder(invalid)).toThrow(/not an M4A\/MP4 file/);
  } finally {
    rmSync(invalid, { force: true });
  }
});
