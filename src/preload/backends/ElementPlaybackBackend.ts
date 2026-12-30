import { layoutFromChannelCount, type ChannelLayoutId } from "@shared/audio/layouts";
import type { AudioFormatInfo, RenderPlan } from "@shared/audio/types";

import type { PlaybackBackend, PlaybackEventSink } from "../PlaybackBackend";

/**
 * The media-element backend. Owns the hidden `<audio>` element and its
 * `MediaElementAudioSourceNode` so its output flows through the shared WebAudio
 * graph. Real element events are raised through the sink (which `Player` gates
 * to the active backend).
 *
 * A `channel-probe` worklet is connected in parallel to the source node and
 * reports the number of channels Chromium actually delivers to Web Audio. This
 * keeps the backend layout-aware without parsing media containers: if Chromium
 * starts delivering multichannel from MediaElementAudioSourceNode, the source
 * format updates and the planner reconfigure the destination automatically.
 */
export class ElementPlaybackBackend implements PlaybackBackend {
  /**
   * Stable post-conversion output node. Player connects this to the effect
   * chain and capture tap once at construction; applyRenderPlan swaps the
   * internal routing behind it.
   */
  readonly sourceNode: AudioNode;

  private readonly rawSource: MediaElementAudioSourceNode;
  private readonly outputGain: GainNode;
  private readonly element: HTMLAudioElement;
  private readonly sink: PlaybackEventSink;
  private readonly ctx: AudioContext;
  private readonly onSourceFormatChange?: (format: AudioFormatInfo) => void;
  private probe: AudioWorkletNode | null = null;
  private probeChannels = 0;
  private format: AudioFormatInfo;
  private plan: RenderPlan | null = null;
  private matrixGraph: {
    splitter: ChannelSplitterNode;
    merger: ChannelMergerNode;
    gains: GainNode[];
  } | null = null;
  private directSourceConnected = true;

  constructor(
    ctx: AudioContext,
    sink: PlaybackEventSink,
    onSourceFormatChange?: (format: AudioFormatInfo) => void
  ) {
    this.sink = sink;
    this.ctx = ctx;
    this.onSourceFormatChange = onSourceFormatChange;

    const element = new Audio();
    element.crossOrigin = "anonymous";
    element.volume = 1;
    this.element = element;
    this.rawSource = ctx.createMediaElementSource(element);
    this.outputGain = ctx.createGain();
    this.sourceNode = this.outputGain;
    this.rawSource.connect(this.outputGain);
    this.format = {
      sampleRate: ctx.sampleRate || 48_000,
      channels: 2,
      layout: "stereo",
      sampleSize: 0,
    };

    const dataless: Array<Parameters<PlaybackEventSink>[0]> = [
      "play",
      "playing",
      "pause",
      "ended",
      "stalled",
      "seeking",
      "seeked",
      "timeupdate",
      "durationchange",
      "ratechange",
    ];
    for (const name of dataless) {
      element.addEventListener(name, () => this.sink(name));
    }
    element.addEventListener("error", (event) => this.sink("error", event));
    // A real "canplay" is the media element's readiness signal.
    element.addEventListener("canplay", () => this.sink("load"));

    void this.attachProbe();

    LOGGER.debug("Media playback backend initialized");
  }

  /** Best-effort channel probe; failure is non-fatal (stays stereo). */
  private async attachProbe(): Promise<void> {
    if (typeof AudioWorkletNode === "undefined" || !this.ctx.audioWorklet) return;
    try {
      await this.ctx.audioWorklet.addModule("audio://worklet/channel-probe.js");
      const probe = new AudioWorkletNode(this.ctx, "channel-probe", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCountMode: "max",
      });
      probe.port.onmessage = (event: MessageEvent) => {
        const channels = (event.data as { type?: string; channels?: number } | null)?.channels;
        if (typeof channels === "number" && Number.isInteger(channels) && channels > 0) {
          this.setProbedChannels(channels);
        }
      };
      this.rawSource.connect(probe);
      this.probe = probe;
      LOGGER.debug("Media channel probe attached");
    } catch (err) {
      LOGGER.debug({ err }, "Media channel probe unavailable; staying stereo");
    }
  }

  private setProbedChannels(channels: number): void {
    if (channels === this.probeChannels) return;
    this.probeChannels = channels;
    const layout: ChannelLayoutId = channels === 2 ? "stereo" : layoutFromChannelCount(channels);
    const next: AudioFormatInfo = {
      sampleRate: this.ctx.sampleRate || this.format.sampleRate,
      channels,
      layout,
      sampleSize: 0,
    };
    this.format = next;
    LOGGER.debug({ channels, layout }, "Media source channel count changed");
    this.onSourceFormatChange?.(next);
  }

  get sourceFormat(): AudioFormatInfo | null {
    return this.format;
  }

  get captureFormat(): AudioFormatInfo | null {
    if (!this.plan) return this.format;
    // The capture tap connects to sourceNode, which is now the post-matrix
    // output (canonical plan output layout), not the raw media source.
    return {
      sampleRate: this.ctx.sampleRate || this.plan.source.sampleRate,
      channels: this.plan.output.channels,
      layout: this.plan.output.layout,
      sampleSize: 0,
    };
  }

  async applyRenderPlan(plan: RenderPlan): Promise<void> {
    // The destination/effect configuration is owned by AudioOutputCoordinator.
    // Here, actually realize the source→output channel matrix between the
    // media source and the shared graph: Web Audio does not apply this custom
    // downmix itself, and exceeding the destination width would otherwise drop
    // (or speaker-mix) channels by Web Audio's default rules.
    this.plan = plan;
    this.rebuildMatrix(plan);
  }

  private rebuildMatrix(plan: RenderPlan): void {
    this.clearMatrixGraph();

    const outChannels = Math.max(1, Math.floor(plan.output.channels) || 1);
    const sourceChannels = Math.max(1, Math.floor(plan.source.channels) || 1);
    const matrix = plan.matrix;
    const valid =
      matrix.length === outChannels &&
      matrix.every((row) => Array.isArray(row) && row.length >= sourceChannels);
    if (!valid) {
      LOGGER.warn(
        { matrixRows: matrix.length, outChannels, sourceChannels },
        "Media render plan matrix has unexpected dimensions; passing source through"
      );
      this.connectDirect();
      return;
    }

    if (sourceChannels === outChannels && isIdentityMatrix(matrix, sourceChannels)) {
      this.connectDirect();
      return;
    }

    const splitter = this.ctx.createChannelSplitter(sourceChannels);
    const merger = this.ctx.createChannelMerger(outChannels);
    const gains: GainNode[] = [];

    for (let out = 0; out < outChannels; out++) {
      const row = matrix[out];
      for (let src = 0; src < sourceChannels; src++) {
        const gainValue = row[src] ?? 0;
        if (gainValue === 0) continue;
        const gain = this.ctx.createGain();
        gain.gain.value = gainValue;
        splitter.connect(gain, src, 0);
        gain.connect(merger, 0, out);
        gains.push(gain);
      }
    }

    this.rawSource.connect(splitter);
    merger.connect(this.outputGain);
    if (this.directSourceConnected) {
      try {
        this.rawSource.disconnect(this.outputGain);
      } catch {
        // Direct connection already replaced.
      }
      this.directSourceConnected = false;
    }
    this.matrixGraph = { splitter, merger, gains };
    LOGGER.debug(
      { sourceChannels, outChannels, gainNodes: gains.length },
      "Media channel matrix applied"
    );
  }

  private connectDirect(): void {
    if (this.directSourceConnected) return;
    try {
      this.rawSource.connect(this.outputGain);
    } catch (err) {
      LOGGER.warn({ err }, "Failed to reconnect media source directly");
      return;
    }
    this.directSourceConnected = true;
  }

  private clearMatrixGraph(): void {
    const graph = this.matrixGraph;
    if (!graph) return;
    this.matrixGraph = null;
    try {
      this.rawSource.disconnect(graph.splitter);
    } catch {
      // Already disconnected.
    }
    try {
      graph.splitter.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      graph.merger.disconnect();
    } catch {
      // Already disconnected.
    }
    for (const gain of graph.gains) {
      try {
        gain.disconnect();
      } catch {
        // Already disconnected.
      }
    }
  }

  load(): Promise<void> {
    LOGGER.debug("Media playback source reset for load");
    this.element.src = `audio://audio?t=${Date.now()}`;
    this.element.load();
    return Promise.resolve();
  }

  async play(): Promise<void> {
    await this.element.play();
  }

  pause(): void {
    this.element.pause();
  }

  stop(): void {
    this.element.pause();
    this.element.currentTime = 0;
    this.element.src = "";
  }

  seek(seconds: number): void {
    this.element.currentTime = seconds;
  }

  get currentTime(): number {
    return this.element.currentTime;
  }

  get duration(): number {
    return this.element.duration;
  }

  get paused(): boolean {
    return this.element.paused;
  }

  get ended(): boolean {
    return this.element.ended;
  }

  get playbackRate(): number {
    return this.element.playbackRate;
  }

  setPlaybackRate(rate: number): void {
    this.element.playbackRate = rate;
  }

  async dispose(): Promise<void> {
    // Drop any leftover source so a stale audio://audio request can't spam.
    this.element.pause();
    this.element.removeAttribute("src");
    this.element.load();
  }

  /** Current render plan (cached for diagnostics/tests). */
  get currentPlan(): RenderPlan | null {
    return this.plan;
  }
}

function isIdentityMatrix(matrix: number[][], size: number): boolean {
  if (matrix.length !== size) return false;
  for (let r = 0; r < size; r++) {
    const row = matrix[r];
    if (!row || row.length !== size) return false;
    for (let c = 0; c < size; c++) {
      const expected = r === c ? 1 : 0;
      if (Math.abs((row[c] ?? 0) - expected) > 1e-9) return false;
    }
  }
  return true;
}
