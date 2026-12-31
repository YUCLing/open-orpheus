/**
 * Streaming linear resampler for interleaved N-channel Float32 audio.
 * Fractional state is carried across `process` calls so block boundaries stay
 * sample-accurate (no clicks between decode frames).
 */
export class InterleavedResampler {
  private step: number; // source samples per output sample
  private readonly channels: number;
  private queues: number[][];
  private qBase = 0; // absolute source index of queues[c][0]
  private pos = 0; // absolute source position (float) of the next output

  constructor(srcRate: number, dstRate: number, channels: number) {
    this.channels = Math.max(1, Math.floor(channels));
    this.step = srcRate / dstRate;
    this.queues = Array.from({ length: this.channels }, () => []);
  }

  get channelCount(): number {
    return this.channels;
  }

  /** Change the source samples consumed per output sample (playback rate). */
  setStep(step: number): void {
    if (Number.isFinite(step) && step > 0) {
      this.step = step;
    }
  }

  reset(): void {
    for (const queue of this.queues) queue.length = 0;
    this.qBase = 0;
    this.pos = 0;
  }

  /** Append interleaved N-channel input at srcRate; return the resampled one. */
  process(input: Float32Array): Float32Array {
    const channels = this.channels;
    const frames = Math.floor(input.length / channels);
    if (frames <= 0) return new Float32Array(0);
    for (let i = 0; i < frames; i++) {
      const base = i * channels;
      for (let c = 0; c < channels; c++) {
        this.queues[c].push(input[base + c]);
      }
    }
    const end = this.qBase + this.queues[0].length;
    const out: number[] = [];
    while (Math.floor(this.pos) + 1 < end) {
      const i0 = Math.floor(this.pos) - this.qBase;
      const f = this.pos - Math.floor(this.pos);
      for (let c = 0; c < channels; c++) {
        const q = this.queues[c];
        out.push(q[i0] + (q[i0 + 1] - q[i0]) * f);
      }
      this.pos += this.step;
    }
    // Drop samples never referenced again; always keep >= 1 so the next push
    // can interpolate across the boundary.
    const keep = this.queues[0].length - 1;
    const drop = Math.max(0, Math.min(Math.floor(this.pos) - this.qBase, keep));
    if (drop > 0) {
      for (const q of this.queues) q.splice(0, drop);
      this.qBase += drop;
    }
    return Float32Array.from(out);
  }
}
