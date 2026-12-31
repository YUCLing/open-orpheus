import { describe, expect, it } from "vitest";

import {
  LEGACY_SIDE_GAIN,
  LEGACY_STEREO_GAINS,
  LEGACY_TRIM,
  legacyStereoMatrix,
  stereoCaptureMatrix,
} from "@shared/audio/downmix";

describe("stereoCaptureMatrix", () => {
  it("returns null for mono and stereo capture nodes (no matrix needed)", () => {
    expect(stereoCaptureMatrix("mono", 1)).toBeNull();
    expect(stereoCaptureMatrix("stereo", 2)).toBeNull();
  });

  it("uses the canonical layout for an 8ch node already in output order", () => {
    // 7.1 canonical: L R C LFE BL BR SL SR. Rears (BL/BR) use the legacy
    // rear gains, sides (SL/SR) the opposite-sign side gains.
    const matrix = stereoCaptureMatrix("7.1", 8);
    expect(matrix).toEqual(
      Array.from({ length: 2 }, (_, out) =>
        Array.from({ length: 8 }, (_, c) => {
          const bedIndex = [0, 1, 2, 3, 6, 7, 4, 5][c];
          return LEGACY_STEREO_GAINS[bedIndex][out];
        })
      )
    );
    expect(matrix?.[0][4]).toBe(LEGACY_SIDE_GAIN); // BL (rear)
    expect(matrix?.[1][6]).toBe(-LEGACY_SIDE_GAIN); // SR (side-right)
    expect(matrix?.[0][6]).toBe(LEGACY_SIDE_GAIN);
  });

  it("uses the canonical layout for 6ch and 12ch output nodes", () => {
    const fiveOne = stereoCaptureMatrix("5.1", 6);
    // 5.1 canonical matches the AV3A bed order: legacy stereo gains apply
    // directly (C/LFE both feed L+R, sides are anti-phase).
    expect(fiveOne?.[0][0]).toBe(LEGACY_TRIM);
    expect(fiveOne?.[0][2]).toBe(LEGACY_TRIM);
    expect(fiveOne?.[1][2]).toBe(LEGACY_TRIM);
    expect(fiveOne?.[0][4]).toBe(LEGACY_SIDE_GAIN);
    expect(fiveOne?.[1][4]).toBe(-LEGACY_SIDE_GAIN);

    const sevenOneFour = stereoCaptureMatrix("7.1.4", 12);
    expect(sevenOneFour?.[0][8]).toBe(LEGACY_SIDE_GAIN); // TFL
    expect(sevenOneFour?.[1][9]).toBe(LEGACY_SIDE_GAIN); // TFR
  });

  it("falls back to the legacy stereo gains for an unknown discrete node", () => {
    expect(stereoCaptureMatrix("discrete", 8)).toEqual(legacyStereoMatrix(8));
  });
});
