/// <reference types="@types/audioworklet" />

/**
 * Parallel tap that reports how many channels a connected node actually
 * delivers. Connected with `channelCountMode: "max"` and no outputs, so it
 * neither alters the audio nor mixes channels.
 *
 *   <- { type: "channels", channels: number }  (only when the count changes)
 */
class ChannelProbeProcessor extends AudioWorkletProcessor {
  private reported = -1;

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (input && input.length > 0) {
      const channels = input.length;
      if (channels !== this.reported) {
        this.reported = channels;
        this.port.postMessage({ type: "channels", channels });
      }
    }
    return true;
  }
}

registerProcessor("channel-probe", ChannelProbeProcessor);
