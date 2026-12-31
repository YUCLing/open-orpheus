import { av3aBridge } from "./bridge";
import { av3aChannel } from "./channel";
import type { AudioPlayInfo, RenderPlan } from "@shared/audio/types";
import type { Av3aTrackInfo } from "@shared/contracts/av3a-api";
import type { AudioFormatInfo } from "@shared/audio/types";
import { PcmPipeline } from "../audio/PcmPipeline";

/**
 * Renders the AV3A decode stream inside the player window's AudioContext.
 *
 * Decoded PCM16 frames arrive on the direct channel from the AV3A decode
 * utility process (`av3aChannel`) — not through main — and this class converts
 * them to Float32 in the output channel layout, resamples to the context rate
 * and pushes them into the `av3a-player` AudioWorklet. The worklet reports
 * consumed frames back, giving an accurate `currentTime` and letting us
 * pause/resume the decode (over the same direct channel) when the buffer grows
 * or shrinks past watermarks. Because the decode + PCM path bypasses main,
 * playback keeps flowing even while main is busy (e.g. a window drag on
 * Windows blocking the main process).
 */
export interface Av3aPcmRendererEvents {
  onOpened?: (info: Av3aTrackInfo) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
  onBuffering?: (buffering: boolean) => void;
}

const HIGH_WATER_SECONDS = 0.5;
const LOW_WATER_SECONDS = 0.15;
/** AVS3-P3 decodes 1024 samples per channel per frame. */
const FRAME_SAMPLES = 1024;

type PendingFrame = {
  data: ArrayBuffer;
  channels: number;
  frameIndex: number;
};

export class Av3aPcmRenderer {
  private readonly ctx: AudioContext;
  private readonly events: Av3aPcmRendererEvents;
  private node: AudioWorkletNode | null = null;
  private destination: AudioNode | null = null;
  private workletPromise: Promise<void> | null = null;
  private active = false;
  private playing = false;
  private stopped = false;
  private flowPaused = false;
  private streamEnded = false;
  private endedEmitted = false;
  private buffering = false;
  /** Output rate = the shared AudioContext's sample rate. */
  private readonly outputRate: number;
  /** Source (decoded) sample rate; known once the track is opened. */
  private sourceRate = 0;
  private sourceChannels = 2;
  private pipeline: PcmPipeline | null = null;
  private durationSeconds = 0;
  private pushedFrames = 0;
  private consumedFrames = 0;
  private startToken = 0;
  /** Content time (seconds) playback started / last seeked to. */
  private baseTimeSeconds = 0;
  /** Frames with an index below this are stale (emitted before a seek). */
  private dropUntilFrame = 0;
  private playbackRate = 1;
  /** Decoded frames waiting for the output node/plan to be ready. */
  private pendingFrames: PendingFrame[] = [];
  private plan: RenderPlan | null = null;
  private outputReady = false;
  /** Decode was paused at open until the output graph is configured. */
  private decodeHeldForOutput = false;
  /** Cancels an in-flight play() if pause/stop/start races its context resume. */
  private playSeq = 0;

  constructor(ctx: AudioContext, events: Av3aPcmRendererEvents = {}) {
    this.ctx = ctx;
    this.outputRate = ctx.sampleRate || 48_000;
    this.events = events;
  }

  get isActive(): boolean {
    return this.active;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentTime(): number {
    return this.baseTimeSeconds + (this.consumedFrames / this.outputRate) * this.playbackRate;
  }

  get duration(): number {
    return this.durationSeconds;
  }

  get outputChannels(): number {
    return this.plan?.output.channels ?? 2;
  }

  /** Format of the output worklet node (the post-conversion capture source). */
  get outputFormat(): AudioFormatInfo {
    const output = this.plan?.output;
    return {
      sampleRate: this.outputRate,
      channels: output?.channels ?? 2,
      layout: output?.layout ?? "stereo",
      sampleSize: 32,
    };
  }

  /** The worklet node; connect this into the effect chain / honeypot. */
  get sourceNode(): AudioWorkletNode | null {
    return this.node;
  }

  /** Whether configureOutput(plan) has created the output node. */
  get isOutputReady(): boolean {
    return this.outputReady && this.node !== null;
  }

  /**
   * Prepare the output graph: remember the effect-chain destination, load the
   * worklet module once, and wait for a RenderPlan before creating the node
   * (its output channel count must match the plan).
   */
  async attach(destination: AudioNode): Promise<void> {
    this.destination = destination;
    await this.ensureWorkletModule();
  }

  private ensureWorkletModule(): Promise<void> {
    if (!this.workletPromise) {
      this.workletPromise = this.ctx.audioWorklet.addModule("audio://worklet/av3a-player.js");
    }
    return this.workletPromise;
  }

  /**
   * Create/recreate the output worklet and pipeline for `plan`, then flush any
   * frames buffered while the track was opening.
   */
  async configureOutput(plan: RenderPlan): Promise<void> {
    if (!this.destination) {
      this.plan = plan;
      return;
    }
    // A start/stop can race the one-time worklet module load; after awaiting it
    // the track may already be cancelled or replaced. Do not create a node (or
    // take ownership of the plan) for a stale configure request.
    const token = this.startToken;
    await this.ensureWorkletModule();
    if (this.startToken !== token) return;
    this.plan = plan;

    const channels = plan.output.channels;
    if (this.node && this.outputReady && channels === this.nodeOutputChannels) {
      // Same width: update the pipeline's matrix/plan without rebuilding.
      this.configurePipeline(plan);
    } else {
      this.rebuildOutputNode(plan, channels);
    }
    this.outputReady = true;
    this.setWorkletPlaying(this.playing);
    this.flushPendingFrames();
    if (this.decodeHeldForOutput) {
      this.decodeHeldForOutput = false;
      // Resume the generator so it can prebuffer up to the high watermark even
      // before the user presses play; evaluateFlow pauses it again there.
      av3aChannel.resume();
    }
    this.evaluateFlow();
    LOGGER.debug(
      {
        outputChannels: channels,
        outputLayout: plan.output.layout,
        conversion: plan.conversion,
        sampleRate: this.outputRate,
      },
      "AV3A output configured"
    );
  }

  private nodeOutputChannels = 2;

  private rebuildOutputNode(plan: RenderPlan, channels: number): void {
    const previous = this.node;
    if (previous) {
      // Detach before dropping the node: it may already have queued a
      // `consumed` report for this thread. That late report must not be
      // counted against the fresh counters of the new output.
      previous.port.onmessage = null;
      try {
        previous.port.postMessage({ type: "reset" });
      } catch {
        // Port already closed.
      }
      try {
        previous.port.close?.();
      } catch {
        // Port already closed.
      }
      try {
        previous.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    const node = new AudioWorkletNode(this.ctx, "av3a-player", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
    });
    node.port.onmessage = (e: MessageEvent) => {
      if (node !== this.node) return;
      this.onWorkletMessage(e.data);
    };
    if (this.destination) node.connect(this.destination);
    this.node = node;
    this.nodeOutputChannels = channels;
    this.configurePipeline(plan);
  }

  private configurePipeline(plan: RenderPlan): void {
    const format = {
      sourceChannels: this.sourceChannels,
      outputChannels: plan.output.channels,
      sourceRate: this.sourceRate || this.outputRate,
      outputRate: this.outputRate,
      playbackRate: this.playbackRate,
    };
    if (!this.pipeline) {
      this.pipeline = new PcmPipeline(plan, format);
    } else {
      this.pipeline.setPlan(plan, format);
      // Already-buffered output belongs to the old layout; the callers of
      // configureOutput/applyRenderPlan flush/seek as needed.
    }
  }

  async start(playInfo: AudioPlayInfo): Promise<void> {
    const token = ++this.startToken;
    this.playSeq += 1;
    this.stopped = false;
    this.active = true;
    this.playing = false;
    this.flowPaused = false;
    this.streamEnded = false;
    this.endedEmitted = false;
    this.buffering = false;
    this.sourceRate = 0;
    this.sourceChannels = 2;
    this.pipeline = null;
    this.plan = null;
    this.outputReady = false;
    this.decodeHeldForOutput = false;
    this.pendingFrames = [];
    this.baseTimeSeconds = 0;
    this.dropUntilFrame = 0;
    this.durationSeconds = 0;
    this.pushedFrames = 0;
    this.consumedFrames = 0;

    this.node?.port.postMessage({ type: "reset" });
    // A freshly loaded track must not play until the user presses play.
    this.setWorkletPlaying(false);

    if (!this.av3aEventBound) {
      this.bindEvents();
    }

    try {
      await av3aBridge.start(playInfo);
      if (token !== this.startToken) return;
      LOGGER.debug({ songId: playInfo.songId }, "AV3A decode session started");
    } catch (error) {
      if (token !== this.startToken) return;
      this.active = false;
      this.events.onError?.(error instanceof Error ? error.message : String(error));
    }
  }

  async stop(): Promise<void> {
    this.startToken += 1;
    this.playSeq += 1;
    this.stopped = true;
    this.active = false;
    this.playing = false;
    this.flowPaused = false;
    this.streamEnded = true;
    this.outputReady = false;
    this.decodeHeldForOutput = false;
    this.pendingFrames = [];
    this.node?.port.postMessage({ type: "reset" });
    this.pipeline?.reset();
    this.setWorkletPlaying(false);
    try {
      await av3aBridge.stop();
    } catch {
      // Ignore: the session may already have ended.
    }
    LOGGER.debug("AV3A playback session stopped");
  }

  async play(): Promise<void> {
    if (!this.active) return;
    const token = ++this.playSeq;
    if (this.ctx.state !== "running") {
      await this.ctx.resume().catch(() => {});
    }
    if (token !== this.playSeq || !this.active) return;
    this.playing = true;
    // Resume consuming at the worklet. The shared AudioContext is only resumed
    // when it is genuinely not running; a normal pause no longer suspends it.
    this.setWorkletPlaying(true);
    this.evaluateFlow();
  }

  pause(): void {
    this.playSeq += 1;
    this.playing = false;
    // Pause at the worklet (render silence, stop consuming) instead of
    // suspending the shared AudioContext: other consumers on the same context
    // (audio effects, honeypot, …) keep running.
    this.setWorkletPlaying(false);
  }

  /** Mirror `playing` into the worklet so it stops consuming while paused. */
  private setWorkletPlaying(playing: boolean): void {
    this.node?.port.postMessage({
      type: playing ? "resume" : "pause",
    });
  }

  /**
   * Set the playback rate. The resampler step changes from the current
   * position onward; already-buffered audio finishes at the old tempo.
   */
  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    if (rate === this.playbackRate) return;
    // Keep content time continuous across the change by rebasing the counters.
    // Preserve only the frames still queued in the worklet so the backpressure
    // accounting does not believe there is a multi-second backlog (which would
    // keep decode paused and stall playback until a seek resets it).
    const buffered = Math.max(0, this.pushedFrames - this.consumedFrames);
    this.baseTimeSeconds = this.currentTime;
    this.consumedFrames = 0;
    this.pushedFrames = buffered;
    this.playbackRate = rate;
    this.pipeline?.setPlaybackRate(rate);
    this.evaluateFlow();
  }

  /**
   * Seek to a content time (seconds). Flushes buffered audio, resets the
   * pipeline, and repositions the decode session to the target frame.
   */
  async seekTo(seconds: number): Promise<void> {
    // After a real stop the decode service is torn down; resuming requires a
    // fresh `load()`. A seek is also meaningless before anything was started.
    if (this.stopped) return;
    if (!this.active && !this.streamEnded) return;

    // Seeking after the track finished (EOF): the decode service restarts on
    // the seek, so clear the ended state and resume so the target section
    // produces PCM again (previously it stalled in silence).
    if (this.streamEnded) {
      this.streamEnded = false;
    }
    if (!this.active) {
      this.active = true;
      this.endedEmitted = false;
      this.playing = true;
    }

    const sec = Number.isFinite(seconds)
      ? Math.max(0, Math.min(seconds, this.duration || seconds))
      : 0;
    const targetFrame =
      this.sourceRate > 0 ? Math.round((sec * this.sourceRate) / FRAME_SAMPLES) : 0;
    this.baseTimeSeconds = sec;
    this.dropUntilFrame = Math.max(0, targetFrame);
    this.consumedFrames = 0;
    this.pushedFrames = 0;
    this.buffering = false;
    this.pendingFrames = [];
    this.pipeline?.reset();
    this.node?.port.postMessage({ type: "reset" });
    // Preserve the play/pause state across the flush (a seek while paused must
    // not start consuming before the user presses play).
    this.setWorkletPlaying(this.playing);
    try {
      av3aChannel.seek(targetFrame);
      av3aChannel.resume();
    } catch {
      // Ignore: a seek racing a session teardown is not fatal.
    }
    this.evaluateFlow();
  }

  /**
   * Apply a new render plan while running (e.g. device changed). Preserves
   * content time and playing state: the output node is rebuilt when the output
   * channel count changes, buffered audio is flushed, and the decode session
   * is repositioned to the captured content time.
   */
  async applyRenderPlan(plan: RenderPlan): Promise<void> {
    if (!this.plan) {
      this.plan = plan;
      return;
    }
    const sameOutput =
      plan.output.channels === this.plan.output.channels &&
      plan.conversion === this.plan.conversion &&
      plan.source.layout === this.plan.source.layout;
    const sameWidth = plan.output.channels === this.nodeOutputChannels;
    if (sameOutput && sameWidth) {
      this.plan = plan;
      return;
    }

    const previousTime = this.currentTime;
    const wasPlaying = this.playing;
    const wasOutputReady = this.outputReady;

    this.plan = plan;
    this.flowPaused = false;
    if (this.sourceRate > 0) {
      this.pushedFrames = 0;
      this.consumedFrames = 0;
      this.pendingFrames = [];
      this.baseTimeSeconds = previousTime;
      if (sameWidth) {
        this.configurePipeline(plan);
      } else {
        this.rebuildOutputNode(plan, plan.output.channels);
        this.outputReady = wasOutputReady;
        if (wasOutputReady) {
          this.setWorkletPlaying(wasPlaying);
        }
      }
      // Like seekTo(): flushing the queue and repositioning the decoder produces
      // fresh audio, so a stale end-of-stream flag must not survive — a
      // momentarily empty queue would otherwise report `ended` and drop the
      // re-decoded frames once `active` becomes false.
      this.streamEnded = false;
      // Reset limiters/resampler state for the new layout.
      this.pipeline?.reset();
      const targetFrame = Math.round((previousTime * this.sourceRate) / FRAME_SAMPLES);
      this.dropUntilFrame = Math.max(0, targetFrame);
      try {
        av3aChannel.seek(targetFrame);
        av3aChannel.resume();
      } catch {
        // Racing a torn-down session is not fatal.
      }
      this.setWorkletPlaying(this.playing);
    }
    this.evaluateFlow();
  }

  /** (Re)build or update the resampler for the current source/output/rate. */
  private updateResamplerStep(): void {
    if (!this.pipeline) {
      if (this.plan && this.sourceRate > 0) this.configurePipeline(this.plan);
      return;
    }
    this.pipeline.setPlaybackRate(this.playbackRate);
  }

  // #region channel events

  private av3aEventBound = false;

  private bindEvents(): void {
    if (this.av3aEventBound) return;
    this.av3aEventBound = true;

    // All decode events arrive on the direct channel from the decode utility
    // process, in order (opened before any pcm). Main is not on this path, so
    // a busy main process can't stall playback.
    av3aChannel.onOpened((info) => {
      this.sourceRate = info.sampleRate || this.sourceRate;
      this.sourceChannels = info.channels > 0 ? info.channels : this.sourceChannels;
      this.durationSeconds = info.durationSeconds;
      // Hold the decode until the output graph is configured for this layout.
      this.decodeHeldForOutput = true;
      av3aChannel.pause();
      LOGGER.debug(
        {
          sampleRate: info.sampleRate,
          channels: info.channels,
          channelConfig: info.channelConfig,
          durationSeconds: info.durationSeconds,
        },
        "AV3A track opened"
      );
      this.events.onOpened?.(info);
    });

    av3aChannel.onPcm((frame) => {
      if (!this.active) return;
      // Drop frames that were decoded before the most recent seek target.
      if (frame.frameIndex < this.dropUntilFrame) {
        return;
      }
      if (this.buffering) {
        this.buffering = false;
        this.events.onBuffering?.(false);
      }
      this.handleFrame(frame);
      this.evaluateFlow();
    });

    av3aChannel.onDone(() => {
      this.streamEnded = true;
      this.maybeEmitEnded();
    });

    av3aChannel.onError((message) => {
      if (!this.active) return;
      this.events.onError?.(message);
    });

    // Fallback: terminal failures that originate in main (e.g. the decode
    // utility process crashing), which never reach the channel.
    av3aBridge.onError((message) => {
      if (!this.active) return;
      this.events.onError?.(message);
    });
  }

  // #endregion

  // #region worklet consumption

  private onWorkletMessage(msg: unknown): void {
    const data = msg as { type?: string; frames?: number };
    if (!data) return;
    if (data.type !== "consumed" || typeof data.frames !== "number") return;

    this.consumedFrames += data.frames;

    if (this.playing && !this.streamEnded && this.pushedFrames - this.consumedFrames <= 0) {
      // Worklet ran dry while we still expect more PCM.
      if (!this.buffering) {
        this.buffering = true;
        this.events.onBuffering?.(true);
      }
    }

    this.maybeEmitEnded();
    this.evaluateFlow();
  }

  // #endregion

  // #region flow control + ended detection

  private queuedSeconds(): number {
    return (this.pushedFrames - this.consumedFrames) / this.outputRate;
  }

  private evaluateFlow(): void {
    if (!this.active) return;
    const queued = this.queuedSeconds() + this.pendingSeconds();

    // Pause the decode once enough is buffered (also before the user presses
    // play, so a track never decodes the whole file into memory while idle).
    if (!this.flowPaused && queued >= HIGH_WATER_SECONDS) {
      this.flowPaused = true;
      av3aChannel.pause();
    } else if (this.flowPaused && this.playing && queued <= LOW_WATER_SECONDS) {
      this.flowPaused = false;
      av3aChannel.resume();
    }
  }

  private pendingSeconds(): number {
    let samples = 0;
    for (const frame of this.pendingFrames) samples += frame.data.byteLength / 2;
    return samples / Math.max(1, this.sourceChannels) / (this.sourceRate || this.outputRate);
  }

  private maybeEmitEnded(): void {
    if (
      this.streamEnded &&
      !this.endedEmitted &&
      this.pendingFrames.length === 0 &&
      this.pushedFrames - this.consumedFrames <= 0
    ) {
      this.endedEmitted = true;
      this.active = false;
      this.playing = false;
      this.events.onEnded?.();
    }
  }

  // #endregion

  // #region PCM conversion

  private handleFrame(frame: PendingFrame): void {
    if (!this.outputReady || !this.plan || !this.node) {
      // Decoded before the output graph is configured: hold a bounded amount
      // and let flow control pause the decode if it exceeds the watermark.
      this.pendingFrames.push(frame);
      return;
    }
    this.pushFrame(frame);
  }

  private flushPendingFrames(): void {
    const pending = this.pendingFrames;
    this.pendingFrames = [];
    for (const frame of pending) {
      if (frame.frameIndex < this.dropUntilFrame) continue;
      this.pushFrame(frame);
    }
  }

  private pushFrame(frame: PendingFrame): void {
    const node = this.node;
    const pipeline = this.pipeline;
    if (!node || !pipeline || !this.outputReady) return;
    const out = pipeline.processPcm16(frame.data, frame.channels);
    if (out.length === 0) return;
    const channels = pipeline.channels;
    // Track frames in OUTPUT-rate frames so pushed/consumed stay comparable.
    this.pushedFrames += out.length / channels;
    node.port.postMessage({ type: "pcm", data: out, channels }, [out.buffer]);
  }

  // #endregion
}
