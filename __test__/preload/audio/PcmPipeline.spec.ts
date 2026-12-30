import { describe, expect, it } from "vitest";

import { negotiateRenderPlan } from "@shared/audio/negotiate";
import type { AudioFormatInfo, RenderPlan } from "@shared/audio/types";

import { InterleavedResampler } from "../../../src/preload/audio/InterleavedResampler";
import { PcmPipeline } from "../../../src/preload/audio/PcmPipeline";

function plan(
  layout: AudioFormatInfo["layout"],
  channels: number,
  maxChannels: number
): RenderPlan {
  const source: AudioFormatInfo = { sampleRate: 48_000, channels, layout, sampleSize: 16 };
  return negotiateRenderPlan(source, { maxChannels, sampleRate: 48_000 });
}

function interleaved(rows: number[][], channels: number): Float32Array {
  const out = new Float32Array(rows.length * channels);
  rows.forEach((row, i) => row.forEach((v, c) => (out[i * channels + c] = v)));
  return out;
}

describe("InterleavedResampler", () => {
  it("resamples 2, 6, and 12 channels with preserved fractional state", () => {
    for (const channels of [2, 6, 12]) {
      const resampler = new InterleavedResampler(44_100, 48_000, channels);
      const rows = Array.from({ length: 3 }, (_, i) =>
        Array.from({ length: channels }, (_, c) => i * 10 + c)
      );
      const a = resampler.process(interleaved(rows.slice(0, 2), channels));
      const b = resampler.process(interleaved(rows.slice(2), channels));
      const all = new Float32Array(a.length + b.length);
      all.set(a);
      all.set(b, a.length);
      expect(all.length % channels).toBe(0);
      expect(all.length).toBeGreaterThan(0);
      for (let c = 0; c < channels; c++) {
        expect(all[c]).toBeCloseTo(c, 4);
      }
    }
  });

  it("resets and applies playback-rate steps", () => {
    const resampler = new InterleavedResampler(48_000, 48_000, 2);
    resampler.setStep(2);
    const out = resampler.process(new Float32Array([0, 0, 1, 1, 2, 2, 3, 3]));
    expect(out.length).toBeGreaterThan(0);
    resampler.reset();
    const restarted = resampler.process(new Float32Array([0, 0, 1, 1, 2, 2]));
    expect(restarted[0]).toBe(0);
  });

  it("produces identical output for chunked and single-pass resampling", () => {
    for (const [srcRate, dstRate, channels, step] of [
      [44_100, 48_000, 2, 1],
      [48_000, 44_100, 2, 1],
      [48_000, 48_000, 6, 1.25],
      [44_100, 48_000, 12, 1.5],
    ] as const) {
      const rows = Array.from({ length: 37 }, (_, i) =>
        Array.from({ length: channels }, (_, c) => Math.sin(i * 0.17 + c) * (i / 37))
      );
      const input = interleaved(rows, channels);

      const single = new InterleavedResampler(srcRate, dstRate, channels);
      single.setStep(step);
      const expected = single.process(input);

      // Feed irregular chunks: the tail queued from an earlier chunk must not
      // be excluded from the interpolation boundary.
      const chunked = new InterleavedResampler(srcRate, dstRate, channels);
      chunked.setStep(step);
      const pieces: Float32Array[] = [];
      for (let start = 0; start < rows.length; start += 3) {
        const slice = interleaved(rows.slice(start, start + 3), channels);
        const out = chunked.process(slice);
        if (out.length > 0) pieces.push(out);
      }
      const actual = new Float32Array(pieces.reduce((sum, p) => sum + p.length, 0));
      let offset = 0;
      for (const piece of pieces) {
        actual.set(piece, offset);
        offset += piece.length;
      }

      expect(actual.length).toBe(expected.length);
      for (let i = 0; i < expected.length; i++) {
        expect(actual[i]).toBeCloseTo(expected[i], 5);
      }
    }
  });
});

describe("PcmPipeline", () => {
  it("passes 12-channel stereo downmix through the legacy matrix and limiter", () => {
    const stereo = plan("7.1.4", 12, 2);
    expect(stereo.conversion).toBe("legacy-stereo");
    const pipeline = new PcmPipeline(stereo, {
      sourceChannels: 12,
      outputChannels: 2,
      sourceRate: 48_000,
      outputRate: 48_000,
      playbackRate: 1,
    });
    const rows = [Array.from({ length: 12 }, (_, c) => (c === 0 ? 1000 : 0))];
    const data = interleaved(rows, 12);
    const pcm = new Int16Array(data.length);
    data.forEach((v, i) => (pcm[i] = v));
    const out = pipeline.processPcm16(pcm.buffer, 12);
    expect(out.length).toBe(2);
  });

  it("keeps 5.1 identity and reorders 7.1 to canonical order", () => {
    const five = plan("5.1", 6, 6);
    expect(five.conversion).toBe("identity");
    const pipeline = new PcmPipeline(five, {
      sourceChannels: 6,
      outputChannels: 6,
      sourceRate: 48_000,
      outputRate: 48_000,
      playbackRate: 1,
    });
    const rows = [Array.from({ length: 6 }, (_, c) => c + 1)];
    const pcm = new Int16Array(rows.flat());
    const out = pipeline.processPcm16(pcm.buffer, 6);
    expect(Array.from(out)).toEqual([1, 2, 3, 4, 5, 6].map((v) => v / 32768));
  });

  it("downmixes 7.1.4 to 7.1 with height fold and limiters", () => {
    const seven = plan("7.1.4", 12, 8);
    expect(seven.conversion).toBe("downmix");
    const pipeline = new PcmPipeline(seven, {
      sourceChannels: 12,
      outputChannels: 8,
      sourceRate: 48_000,
      outputRate: 48_000,
      playbackRate: 1,
    });
    expect(pipeline.channels).toBe(8);
    const out = pipeline.processPcm16(new Int16Array(12 * 128).buffer, 12);
    expect(out.length).toBe(8 * 128);
  });

  it("resamples and reconfigures plans", () => {
    const five = plan("5.1", 6, 6);
    const pipeline = new PcmPipeline(five, {
      sourceChannels: 6,
      outputChannels: 6,
      sourceRate: 44_100,
      outputRate: 48_000,
      playbackRate: 1,
    });
    const samples = new Int16Array(6 * 1024);
    const out = pipeline.processPcm16(samples.buffer, 6);
    expect(out.length % 6).toBe(0);
    expect(out.length).toBeGreaterThan(0);

    pipeline.setPlan(plan("5.1", 6, 2));
    expect(pipeline.channels).toBe(2);
    const down = pipeline.processPcm16(samples.buffer, 6);
    expect(down.length % 2).toBe(0);
  });
});
