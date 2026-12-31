import { describe, expect, it } from "vitest";

import {
  buildDownmixMatrix,
  canonicalDownmixMatrix,
  isPermutationMatrix,
  legacyStereoMatrix,
  multiplyMatrix,
  normalizeSourceOrder,
} from "@shared/audio/downmix";
import { layoutFromAv3aChannelConfig } from "@shared/audio/layouts";
import { negotiateRenderPlan } from "@shared/audio/negotiate";
import type { AudioFormatInfo, OutputCapability } from "@shared/audio/types";

function format(layout: AudioFormatInfo["layout"], channels: number): AudioFormatInfo {
  return { sampleRate: 48_000, channels, layout, sampleSize: 16 };
}

const cap = (maxChannels: number): OutputCapability => ({ maxChannels, sampleRate: 48_000 });

describe("negotiateRenderPlan", () => {
  it("maps 7.1.4 sources to the best layout within source and device limits", () => {
    const source = format("7.1.4", 12);
    expect(negotiateRenderPlan(source, cap(12)).output).toMatchObject({
      layout: "7.1.4",
      channels: 12,
    });
    expect(negotiateRenderPlan(source, cap(8)).output).toMatchObject({
      layout: "7.1",
      channels: 8,
    });
    expect(negotiateRenderPlan(source, cap(6)).output).toMatchObject({
      layout: "5.1",
      channels: 6,
    });
    expect(negotiateRenderPlan(source, cap(4)).output).toMatchObject({
      layout: "4.0",
      channels: 4,
    });
    expect(negotiateRenderPlan(source, cap(2)).output).toMatchObject({
      layout: "stereo",
      channels: 2,
    });
  });

  it("never upmixes stereo on a large device and keeps 5.1 on 8-channel devices", () => {
    expect(negotiateRenderPlan(format("stereo", 2), cap(12)).output).toMatchObject({
      layout: "stereo",
      channels: 2,
    });
    expect(negotiateRenderPlan(format("5.1", 6), cap(8)).output).toMatchObject({
      layout: "5.1",
      channels: 6,
    });
    expect(negotiateRenderPlan(format("7.1", 8), cap(6)).output).toMatchObject({
      layout: "5.1",
      channels: 6,
    });
  });

  it("maps mono to stereo and unsupported layouts to stereo", () => {
    expect(negotiateRenderPlan(format("mono", 1), cap(12)).output.channels).toBe(2);
    expect(negotiateRenderPlan(format("HOA2", 9), cap(12)).output).toMatchObject({
      layout: "stereo",
      channels: 2,
    });
    expect(negotiateRenderPlan(format("5.1.2", 8), cap(8)).output).toMatchObject({
      layout: "stereo",
      channels: 2,
    });
  });

  it("uses discrete output for unknown >6-channel sources only when the device supports it", () => {
    const source = format("discrete", 8);
    expect(negotiateRenderPlan(source, cap(8)).output).toMatchObject({
      layout: "discrete",
      channels: 8,
      interpretation: "discrete",
    });
    expect(negotiateRenderPlan(source, cap(6)).output).toMatchObject({
      layout: "stereo",
      channels: 2,
    });
  });

  it("bypasses effects outside stereo and handles zero capability", () => {
    expect(negotiateRenderPlan(format("5.1", 6), cap(12)).effects).toBe("bypass");
    expect(negotiateRenderPlan(format("5.1", 6), cap(0)).output.channels).toBe(2);
  });
});

describe("downmix matrices", () => {
  it("preserves the legacy AV3A stereo matrix exactly", () => {
    const matrix = buildDownmixMatrix("7.1.4", 12, 2, "stereo");
    expect(matrix).toEqual(legacyStereoMatrix(12));
    expect(matrix[0][0]).toBe(0.85);
    expect(matrix[0][4]).toBe(0.85 / Math.SQRT2);
    expect(matrix[1][5]).toBe(0.85 / Math.SQRT2);
  });

  it("normalizes AV3A 7.1 side/rear order to the canonical output order", () => {
    const matrix = normalizeSourceOrder("7.1", 8);
    expect(matrix[4][6]).toBe(1); // BL output gets Lrs
    expect(matrix[6][4]).toBe(1); // SL output gets Lss
    expect(isPermutationMatrix(matrix)).toBe(true);
  });

  it("keeps identity for a matching layout", () => {
    const matrix = buildDownmixMatrix("7.1.4", 12, 12, "7.1.4");
    expect(isPermutationMatrix(matrix)).toBe(true);
    expect(matrix.length).toBe(12);
  });

  it("composes 7.1.4 → 7.1 → 5.1 → 4.0 → stereo reductions", () => {
    const to71 = canonicalDownmixMatrix("7.1.4", "7.1");
    expect(to71.length).toBe(8);
    expect(to71[0][8]).toBeCloseTo(Math.SQRT1_2, 10); // TFL → L

    const to51 = canonicalDownmixMatrix("7.1", "5.1");
    expect(to51[4][4]).toBeCloseTo(Math.SQRT1_2, 10); // BL → SL
    expect(to51[4][5]).toBe(0); // BR goes to SR

    const to40 = canonicalDownmixMatrix("5.1", "4.0");
    expect(to40[0][2]).toBeCloseTo(Math.SQRT1_2, 10); // C → L
    expect(to40[0][3]).toBe(0); // LFE dropped

    const toStereo = canonicalDownmixMatrix("4.0", "stereo");
    expect(toStereo).toEqual([
      [0.5, 0, 0.5, 0],
      [0, 0.5, 0, 0.5],
    ]);
  });

  it("multiplies matrices in the expected order", () => {
    const a = [
      [1, 1],
      [0, 1],
    ];
    const b = [
      [1, 0],
      [0, 2],
    ];
    expect(multiplyMatrix(a, b)).toEqual([
      [1, 2],
      [0, 2],
    ]);
  });
});

describe("layoutFromAv3aChannelConfig", () => {
  it("maps every decoder channel-config name to its layout id", () => {
    for (const name of [
      "mono",
      "stereo",
      "4.0",
      "5.1",
      "7.1",
      "5.1.2",
      "5.1.4",
      "7.1.2",
      "7.1.4",
      "10.2",
      "22.2",
      "HOA1",
      "HOA2",
      "HOA3",
    ]) {
      expect(layoutFromAv3aChannelConfig(name)).toBe(name);
    }
  });

  it("falls back to discrete for missing or unknown names", () => {
    expect(layoutFromAv3aChannelConfig(null)).toBe("discrete");
    expect(layoutFromAv3aChannelConfig(undefined)).toBe("discrete");
    expect(layoutFromAv3aChannelConfig("")).toBe("discrete");
    expect(layoutFromAv3aChannelConfig("something-new")).toBe("discrete");
  });
});
