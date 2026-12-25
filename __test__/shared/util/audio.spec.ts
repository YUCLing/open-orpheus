import { describe, expect, it } from "vitest";

import { dbToGain } from "@shared/util/audio";

describe("dbToGain", () => {
  it("maps 0 dB to unity gain", () => {
    expect(dbToGain(0)).toBe(1);
  });

  it("maps +20 dB to 10x", () => {
    expect(dbToGain(20)).toBeCloseTo(10, 10);
  });

  it("maps -6 dB to about half gain", () => {
    expect(dbToGain(-6)).toBeCloseTo(0.5011872336, 9);
  });

  it("maps -Infinity dB to silence", () => {
    expect(dbToGain(-Infinity)).toBe(0);
  });
});
