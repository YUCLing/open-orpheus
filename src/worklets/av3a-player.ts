/// <reference types="@types/audioworklet" />

/**
 * Playback worklet for the AV3A decode path.
 *
 * The renderer converts decoded frames (already in the output channel layout
 * and sample rate) and pushes interleaved Float32 blocks through this port.
 * The worklet queues them and renders exactly 128 samples per callback across
 * however many output channels the node was created with. It reports consumed
 * frames back so the player can compute an accurate `currentTime` and apply
 * decode backpressure.
 *
 * Messages:
 *   -> { type: "pcm", data: Float32Array, channels: number }  interleaved, transferable
 *   -> { type: "pause" }                     stop consuming (render silence)
 *   -> { type: "resume" }
 *   -> { type: "reset" }
 *   <- { type: "consumed", frames: number }
 */

const REPORT_EVERY_FRAMES = 1024;

type PcmBlock = {
  data: Float32Array;
  channels: number;
  frames: number;
  pos: number;
};

class Av3aPlayerProcessor extends AudioWorkletProcessor {
  private blocks: PcmBlock[] = [];
  private consumedSinceReport = 0;
  /** While paused, render silence and do NOT consume (playhead stays frozen). */
  private paused = false;
  private readonly outputChannels: number;

  constructor(options?: AudioWorkletNodeOptions) {
    super();
    const configured = options?.outputChannelCount?.[0];
    this.outputChannels = configured && configured > 0 ? configured : 2;
    this.port.onmessage = (e: MessageEvent) => {
      const msg = e.data as { type: string; data?: Float32Array; channels?: number };
      if (!msg) return;
      if (msg.type === "reset") {
        this.blocks = [];
        this.consumedSinceReport = 0;
        return;
      }
      if (msg.type === "pause") {
        this.paused = true;
        return;
      }
      if (msg.type === "resume") {
        this.paused = false;
        return;
      }
      if (msg.type === "pcm" && msg.data) {
        this.push(msg.data, msg.channels ?? this.outputChannels);
      }
    };
  }

  private push(interleaved: Float32Array, channels: number): void {
    const ch = channels > 0 ? Math.floor(channels) : this.outputChannels;
    const frames = Math.floor(interleaved.length / ch);
    if (frames <= 0) return;
    // Copy into an owned buffer: the transferred ArrayBuffer is detached in the
    // worker but the underlying sample array stays valid.
    this.blocks.push({ data: interleaved, channels: ch, frames, pos: 0 });
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const channelCount = output.length;
    const length = output[0].length;

    // Paused: render silence without consuming or reporting, so the playhead
    // stays frozen while the shared AudioContext keeps running (other graph
    // nodes — effects, honeypot — stay alive).
    if (this.paused) {
      for (let c = 0; c < channelCount; c++) output[c].fill(0);
      return true;
    }

    let produced = 0;
    while (produced < length) {
      const head = this.blocks[0];
      if (!head) break;
      const available = head.frames - head.pos;
      const take = Math.min(length - produced, available);
      const copyChannels = Math.min(channelCount, head.channels);
      for (let c = 0; c < copyChannels; c++) {
        const plane = output[c];
        const base = head.pos * head.channels + c;
        for (let i = 0; i < take; i++) {
          plane[produced + i] = head.data[base + i * head.channels];
        }
      }
      // Channels the block does not provide stay silent (outputs are zeroed
      // below only for the underrun tail; clear them for this block segment).
      for (let c = copyChannels; c < channelCount; c++) {
        output[c].fill(0, produced, produced + take);
      }
      head.pos += take;
      produced += take;
      if (head.pos >= head.frames) {
        this.blocks.shift();
      }
    }

    // Underrun: output silence until more PCM arrives.
    for (let c = 0; c < channelCount; c++) {
      output[c].fill(0, produced);
    }

    this.consumedSinceReport += produced;
    if (this.consumedSinceReport >= REPORT_EVERY_FRAMES) {
      this.port.postMessage({
        type: "consumed",
        frames: this.consumedSinceReport,
      });
      this.consumedSinceReport = 0;
    } else if (this.blocks.length === 0 && this.consumedSinceReport > 0) {
      // The queue drained with a partial (< REPORT_EVERY_FRAMES) tail. Flush it
      // now so the player's consumed counter reaches `pushed` exactly when the
      // last sample plays, letting it emit "ended" reliably.
      this.port.postMessage({
        type: "consumed",
        frames: this.consumedSinceReport,
      });
      this.consumedSinceReport = 0;
    }
    return true;
  }
}

registerProcessor("av3a-player", Av3aPlayerProcessor);
