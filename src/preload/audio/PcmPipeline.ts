import {
  LIMITER_CEILING,
  LIMITER_ENVELOPE_DECAY,
  LIMITER_GAIN_ATTACK,
  LIMITER_GAIN_RELEASE,
  LIMITER_RING_LENGTH,
} from "@shared/audio/downmix";
import type { RenderPlan } from "@shared/audio/types";

import { InterleavedResampler } from "./InterleavedResampler";

/**
 * Lookahead peak limiter for one channel. Samples are processed in PCM16
 * units (~±32768). The output is delayed by one ring length so the gain —
 * derived from the incoming (undelayed) envelope — is already applied by the
 * time the loud sample reaches the output.
 */
class ChannelLimiter {
  private readonly ring = new Float32Array(LIMITER_RING_LENGTH);
  private write = 0;
  private envelope = 0;
  private gain = 1;

  reset(): void {
    this.ring.fill(0);
    this.write = 0;
    this.envelope = 0;
    this.gain = 1;
  }

  processSample(sample: number): number {
    this.ring[this.write] = sample;
    const read = (this.write + 1) % LIMITER_RING_LENGTH;
    this.write = read;

    // Envelope decay (~0.01%/sample): track the peak, fall back slowly.
    this.envelope = Math.max(this.envelope * LIMITER_ENVELOPE_DECAY, Math.abs(sample));
    // Target gain: reduce once the envelope exceeds the ceiling (~0.9999 LSB).
    const target = this.envelope > LIMITER_CEILING ? LIMITER_CEILING / this.envelope : 1.0;
    this.gain = LIMITER_GAIN_ATTACK * target + LIMITER_GAIN_RELEASE * this.gain;
    return this.gain * this.ring[read];
  }
}

export interface PcmPipelineFormat {
  sourceChannels: number;
  outputChannels: number;
  sourceRate: number;
  outputRate: number;
  playbackRate: number;
}

/**
 * Source-format → output-format conversion shared by decoded PCM streams:
 * PCM16→Float32, source→output channel matrix, optional per-channel limiter,
 * and N-channel resampling.
 */
export class PcmPipeline {
  private plan: RenderPlan;
  private format: PcmPipelineFormat;
  private resampler: InterleavedResampler | null = null;
  private limiters: ChannelLimiter[] = [];
  private outputChannels: number;

  constructor(plan: RenderPlan, format: PcmPipelineFormat) {
    this.plan = plan;
    this.format = format;
    this.outputChannels = plan.output.channels;
    this.limiters = Array.from({ length: this.outputChannels }, () => new ChannelLimiter());
    this.updateResampler();
  }

  /** Queue a freshly decoded PCM16 frame. Returns output-rate interleaved Float32. */
  processPcm16(data: ArrayBuffer, sourceChannels: number): Float32Array {
    const planar = this.pcm16ToFloatFrame(data, sourceChannels);
    if (planar[0]?.length === 0) return new Float32Array(0);
    const mapped = this.applyMatrix(planar, sourceChannels);
    this.applyLimiters(mapped);
    const interleaved = this.interleave(mapped, this.outputChannels);
    if (interleaved.length === 0) return interleaved;
    return this.resampler ? this.resampler.process(interleaved) : interleaved;
  }

  /** Output channels the plan's matrix and limiters are configured for. */
  get channels(): number {
    return this.outputChannels;
  }

  get outputRate(): number {
    return this.format.outputRate;
  }

  get currentPlan(): RenderPlan {
    return this.plan;
  }

  /** Reconfigure on a new render plan without losing resampler state when possible. */
  setPlan(plan: RenderPlan, format: Partial<PcmPipelineFormat> = {}): void {
    this.plan = plan;
    this.format = { ...this.format, ...format };
    this.outputChannels = plan.output.channels;
    this.limiters = Array.from({ length: this.outputChannels }, () => new ChannelLimiter());
    this.updateResampler();
  }

  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.format = { ...this.format, playbackRate: rate };
    this.updateResampler();
  }

  reset(): void {
    for (const limiter of this.limiters) limiter.reset();
    this.resampler?.reset();
  }

  setOutputRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0 || rate === this.format.outputRate) return;
    this.format = { ...this.format, outputRate: rate };
    this.updateResampler();
  }

  private pcm16ToFloatFrame(data: ArrayBuffer, sourceChannels: number): Float32Array[] {
    const channels = Math.max(1, Math.floor(sourceChannels));
    const src = new Int16Array(data);
    const frames = Math.floor(src.length / channels);
    const planar = Array.from({ length: channels }, () => new Float32Array(frames));
    const scale = 1 / 32768;
    for (let i = 0; i < frames; i++) {
      const base = i * channels;
      for (let c = 0; c < channels; c++) planar[c][i] = src[base + c] * scale;
    }
    return planar;
  }

  private applyMatrix(source: Float32Array[], sourceChannels: number): Float32Array[] {
    const matrix = this.plan.matrix;
    const frames = source[0]?.length ?? 0;
    const outChannels = this.plan.output.channels;
    const result = Array.from({ length: outChannels }, () => new Float32Array(frames));
    if (matrix.length !== outChannels) return result;

    const isIdentity = this.plan.conversion === "identity" && outChannels === sourceChannels;
    if (isIdentity) {
      for (let c = 0; c < outChannels; c++) {
        const row = matrix[c];
        // Identity is still read from the matrix: it may be a reorder permutation.
        for (let src = 0; src < sourceChannels; src++) {
          const gain = row?.[src] ?? 0;
          if (gain === 0) continue;
          const input = source[src];
          const output = result[c];
          if (gain === 1) {
            output.set(input);
          } else {
            for (let i = 0; i < frames; i++) output[i] += input[i] * gain;
          }
        }
      }
      return result;
    }

    for (let out = 0; out < outChannels; out++) {
      const row = matrix[out];
      if (!row) continue;
      const output = result[out];
      for (let src = 0; src < sourceChannels; src++) {
        const gain = row[src] ?? 0;
        if (gain === 0) continue;
        const input = source[src];
        for (let i = 0; i < frames; i++) output[i] += input[i] * gain;
      }
    }
    return result;
  }

  private applyLimiters(channels: Float32Array[]): void {
    if (this.plan.conversion === "identity") return;
    for (let c = 0; c < channels.length; c++) {
      const limiter = this.limiters[c];
      if (!limiter) continue;
      const samples = channels[c];
      for (let i = 0; i < samples.length; i++) {
        samples[i] = limiter.processSample(samples[i] * 32768) / 32768;
      }
    }
  }

  private interleave(channels: Float32Array[], count: number): Float32Array {
    const frames = channels[0]?.length ?? 0;
    if (frames === 0 || count <= 0) return new Float32Array(0);
    const out = new Float32Array(frames * count);
    for (let i = 0; i < frames; i++) {
      const base = i * count;
      for (let c = 0; c < count; c++) {
        out[base + c] = channels[c]?.[i] ?? 0;
      }
    }
    return out;
  }

  private updateResampler(): void {
    const { sourceChannels, outputChannels, sourceRate, outputRate, playbackRate } = this.format;
    if (
      sourceChannels <= 0 ||
      sourceRate <= 0 ||
      !Number.isFinite(playbackRate) ||
      playbackRate <= 0
    ) {
      this.resampler = null;
      return;
    }
    const needsResample = sourceRate !== outputRate || playbackRate !== 1;
    if (!needsResample) {
      this.resampler = null;
      return;
    }
    if (!this.resampler || this.resampler.channelCount !== outputChannels) {
      this.resampler = new InterleavedResampler(sourceRate, outputRate, outputChannels);
    }
    this.resampler.setStep((playbackRate * sourceRate) / outputRate);
  }
}
