import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

import { Av3AM4ADecoder } from "../index";

const fixture = fileURLToPath(new URL("./fixtures/corner-shop.m4a", import.meta.url));
const referencePcm = fileURLToPath(
  new URL("./fixtures/corner-shop-reference.pcm", import.meta.url)
);

interface Info {
  sampleRate: number;
  channels: number;
  frameCount: number;
  durationSeconds: number;
  mediaStart: number;
  mediaEnd: number;
}

interface SampleRange {
  done: boolean;
  start?: number;
  end?: number;
}

interface DecodedFrame {
  done: boolean;
  data?: ArrayBuffer;
  frameIndex?: number;
  sampleRate?: number;
  channels?: number;
  channelConfig?: string | null;
}

test("decodes a real stereo fixture and closes idempotently", () => {
  const decoder = new Av3AM4ADecoder(fixture);
  const info = decoder.info() as Info;

  expect(info.sampleRate).toBe(48_000);
  expect(info.channels).toBe(2);
  expect(info.frameCount).toBe(94);
  expect(info.durationSeconds).toBeCloseTo(2.005, 3);
  expect(info.mediaStart).toBe(44);
  expect(info.mediaEnd).toBeGreaterThan(info.mediaStart);

  expect(decoder.position()).toBe(0);
  const range = decoder.nextSampleRange() as SampleRange;
  expect(range.done).toBe(false);
  expect(range.start).toBe(info.mediaStart);

  let frames = 0;
  let samples = 0;
  let hasAudio = false;
  for (;;) {
    const frame = decoder.decodeNext() as DecodedFrame;
    if (frame.done) break;

    frames += 1;
    const bytes = new Uint8Array(frame.data as ArrayBuffer);
    if (!hasAudio) hasAudio = bytes.some((byte) => byte !== 0);
    samples += bytes.byteLength / (2 * (frame.channels ?? 2));

    if (frames === 1) {
      // 1024 samples * 2 channels * 16-bit PCM.
      expect(bytes.byteLength).toBe(4_096);
      expect(frame.sampleRate).toBe(48_000);
      expect(frame.channels).toBe(2);
      expect(frame.channelConfig).toBe("stereo");
    }
  }

  expect(frames).toBe(info.frameCount);
  expect(samples).toBe(96_256);
  expect(hasAudio).toBe(true);

  const done = decoder.decodeNext() as DecodedFrame;
  expect(done.done).toBe(true);
  expect(done.channelConfig).toBeNull();

  decoder.close();
  expect(() => decoder.close()).not.toThrow();
  expect(() => decoder.decodeNext()).toThrow(/closed/);
});

test("matches the reference decoder waveform", () => {
  const decoder = new Av3AM4ADecoder(fixture);
  const chunks: Buffer[] = [];
  for (;;) {
    const frame = decoder.decodeNext() as DecodedFrame;
    if (frame.done) break;
    chunks.push(Buffer.from(frame.data as ArrayBuffer));
  }
  decoder.close();

  const decoded = Buffer.concat(chunks);
  const reference = readFileSync(referencePcm);
  expect(decoded.length).toBe(reference.length);

  // Cross-implementation tolerance: the Rust decoder and the C reference use
  // different FFT/neural paths, so the output is close but not bit-identical.
  // This is ~36 dB SNR and >0.9998 correlation on this excerpt; the bounds
  // below catch silence, noise, channel swaps, truncation and gross corruption.
  let maxDiff = 0;
  let diffSq = 0;
  let signalSq = 0;
  for (let offset = 0; offset < decoded.length; offset += 2) {
    const value = decoded.readInt16LE(offset);
    const expected = reference.readInt16LE(offset);
    const diff = value - expected;
    maxDiff = Math.max(maxDiff, Math.abs(diff));
    diffSq += diff * diff;
    signalSq += expected * expected;
  }
  expect(maxDiff).toBeLessThanOrEqual(8_192);
  expect(10 * Math.log10(signalSq / diffSq)).toBeGreaterThanOrEqual(30);

  for (const channel of [0, 1]) {
    let count = 0;
    let sumDecoded = 0;
    let sumReference = 0;
    let sumDecodedSq = 0;
    let sumReferenceSq = 0;
    let sumProduct = 0;
    for (let offset = channel * 2; offset < decoded.length; offset += 4) {
      const value = decoded.readInt16LE(offset);
      const expected = reference.readInt16LE(offset);
      count += 1;
      sumDecoded += value;
      sumReference += expected;
      sumDecodedSq += value * value;
      sumReferenceSq += expected * expected;
      sumProduct += value * expected;
    }
    const numerator = count * sumProduct - sumDecoded * sumReference;
    const denominator = Math.sqrt(
      (count * sumDecodedSq - sumDecoded * sumDecoded) *
        (count * sumReferenceSq - sumReference * sumReference)
    );
    expect(numerator / denominator).toBeGreaterThan(0.999);
  }
});

test("seeks to an exact frame", () => {
  const decoder = new Av3AM4ADecoder(fixture);
  decoder.seekToFrame(10);

  const frame = decoder.decodeNext() as DecodedFrame;
  expect(frame.done).toBe(false);
  expect(frame.frameIndex).toBe(10);
  expect(decoder.position()).toBe(11);
  decoder.close();
});
