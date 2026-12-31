/// <reference types="@types/audioworklet" />

const PACKET_FRAMES = 3200; // 3200 stereo frames * 2ch * 2B = 12800 bytes
const PACKET_BYTES = PACKET_FRAMES * 2 * 2;

/** Clamp a float sample to the normalized range before 16-bit conversion. */
function clampSample(value: number): number {
  return value > 1 ? 1 : value < -1 ? -1 : value;
}

/**
 * PCM capture tap. Always emits the existing stereo interleaved 16-bit packet
 * format (3200 stereo frames) regardless of how many input channels the
 * source node carries. When the source is multichannel the renderer configures
 * a source→stereo gain matrix via `setMatrix`; stereo sources use identity
 * (L/R pass-through), preserving byte-identical output for old stereo content.
 */
class PcmHoneypotProcessor extends AudioWorkletProcessor {
  private _buf: ArrayBuffer;
  private _dv: DataView;
  private _off: number;
  private _frames: number;
  private matrix: number[][] | null = null;

  constructor() {
    super();
    this._buf = new ArrayBuffer(PACKET_BYTES);
    this._dv = new DataView(this._buf);
    this._off = 0;
    this._frames = 0;

    this.port.onmessage = (e: MessageEvent) => {
      const data = e.data as "reset" | { type?: string; matrix?: number[][] } | null | undefined;
      if (data === "reset") {
        this._buf = new ArrayBuffer(PACKET_BYTES);
        this._dv = new DataView(this._buf);
        this._off = 0;
        this._frames = 0;
        return;
      }
      if (data && typeof data === "object" && data.type === "setMatrix") {
        if (Array.isArray(data.matrix) && data.matrix.length >= 2) {
          this.matrix = data.matrix.map((row) => row.map((gain) => Number(gain) || 0));
        } else {
          this.matrix = null;
        }
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;

    const len = input[0].length;

    for (let i = 0; i < len; i++) {
      let l: number;
      let r: number;
      if (this.matrix && input.length > 2) {
        let sl = 0;
        let sr = 0;
        const leftRow = this.matrix[0];
        const rightRow = this.matrix[1];
        for (let c = 0; c < input.length; c++) {
          const sample = input[c][i];
          sl += sample * (leftRow[c] ?? 0);
          sr += sample * (rightRow[c] ?? 0);
        }
        l = sl;
        r = sr;
      } else {
        l = input[0][i];
        r = input.length > 1 ? input[1][i] : l;
      }
      const clampedL = clampSample(l);
      const clampedR = clampSample(r);
      this._dv.setInt16(
        this._off,
        (clampedL < 0 ? clampedL * 0x8000 : clampedL * 0x7fff) | 0,
        true
      );
      this._off += 2;
      this._dv.setInt16(
        this._off,
        (clampedR < 0 ? clampedR * 0x8000 : clampedR * 0x7fff) | 0,
        true
      );
      this._off += 2;

      if (this._off >= PACKET_BYTES) {
        const pts = Math.round(((this._frames + i + 1 - PACKET_FRAMES) / sampleRate) * 1000);
        this.port.postMessage({ data: this._buf, pts }, [this._buf]);
        this._buf = new ArrayBuffer(PACKET_BYTES);
        this._dv = new DataView(this._buf);
        this._off = 0;
      }
    }

    this._frames += len;
    return true;
  }
}

registerProcessor("pcm-honeypot", PcmHoneypotProcessor);

// Mark the worklet as a module so tests can dynamically import it.
export {};
