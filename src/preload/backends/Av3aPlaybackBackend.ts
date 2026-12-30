import type { AudioFormatInfo, AudioPlayInfo, RenderPlan } from "@shared/audio/types";
import { layoutFromAv3aChannelConfig, type ChannelLayoutId } from "@shared/audio/layouts";
import type { PlaybackBackend, PlaybackEventSink } from "../PlaybackBackend";
import { Av3aPcmRenderer } from "../av3a/Av3aPcmRenderer";
import type { Av3aTrackInfo } from "@shared/contracts/av3a-api";

/**
 * The AV3A decode backend. Owns an `Av3aPcmRenderer` (worklet playback,
 * PCM resampling/channel conversion, seek/rate) plus the AV3A timeupdate
 * clock, and raises the same media events as the media-element backend
 * through the sink.
 */
export class Av3aPlaybackBackend implements PlaybackBackend {
  private readonly renderer: Av3aPcmRenderer;
  private readonly sink: PlaybackEventSink;
  private readonly resolvePlan: (source: AudioFormatInfo) => Promise<RenderPlan>;
  private clock: number | null = null;
  private clockTime = -1;
  private openResolve: ((info: Av3aTrackInfo) => void) | null = null;
  private playbackRateValue = 1;
  private format: AudioFormatInfo | null = null;
  private loadReady: Promise<void> = Promise.resolve();
  private outputReady = false;
  /** Latest plan requested while the output graph was not ready yet. */
  private pendingPlan: RenderPlan | null = null;
  /** True while flushPendingPlan is applying a plan to the renderer. */
  private applyingPlan = false;
  /**
   * Bumped by pause/stop/load/dispose to cancel a play() that is still waiting
   * for loadReady. The token is claimed when play() is called, before awaiting,
   * so a later transport command wins over the pending start.
   */
  private playRequestSeq = 0;

  constructor(
    ctx: AudioContext,
    effectInput: AudioNode,
    sink: PlaybackEventSink,
    resolvePlan: (source: AudioFormatInfo) => Promise<RenderPlan>
  ) {
    this.sink = sink;
    this.resolvePlan = resolvePlan;
    this.renderer = new Av3aPcmRenderer(ctx, {
      onOpened: (info) => {
        this.outputReady = false;
        this.openResolve?.(info);
        this.openResolve = null;
      },
      onEnded: () => {
        this.stopClock();
        this.sink("ended");
        this.sink("pause");
      },
      onError: (message) => this.sink("error", new Error(message)),
      onBuffering: (buffering) => this.sink(buffering ? "stalled" : "playing"),
    });
    void this.renderer.attach(effectInput);
  }

  get sourceNode(): AudioNode | null {
    return this.renderer.sourceNode;
  }

  get sourceFormat(): AudioFormatInfo | null {
    return this.format;
  }

  get captureFormat(): AudioFormatInfo | null {
    // The capture tap connects to renderer.sourceNode, which emits the
    // post-conversion output format (not the raw decoder layout).
    if (!this.outputReady) return null;
    return this.renderer.outputFormat;
  }

  get currentTime(): number {
    return this.renderer.currentTime;
  }

  get duration(): number {
    return this.renderer.duration;
  }

  get paused(): boolean {
    return !this.renderer.isPlaying;
  }

  get ended(): boolean {
    return false;
  }

  get playbackRate(): number {
    return this.playbackRateValue;
  }

  setPlaybackRate(rate: number): void {
    this.playbackRateValue = rate;
    this.renderer.setPlaybackRate(rate);
    this.sink("ratechange");
  }

  async load(playInfo: AudioPlayInfo): Promise<void> {
    const token = Symbol("av3a-load");
    this.playRequestSeq += 1;
    this.outputReady = false;
    this.pendingPlan = null;
    this.format = null;
    this.loadReady = this.doLoad(playInfo, token);
    await this.loadReady;
  }

  private loadToken: symbol | null = null;

  private async doLoad(playInfo: AudioPlayInfo, token: symbol): Promise<void> {
    this.loadToken = token;
    const opened = new Promise<Av3aTrackInfo>((resolve) => {
      this.openResolve = resolve;
    });
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.renderer.start(playInfo);
      const info = await Promise.race([
        opened,
        new Promise<never>((_, reject) => {
          openTimer = setTimeout(() => reject(new Error("AV3A open timed out")), 15_000);
        }),
      ]).finally(() => {
        if (openTimer !== undefined) clearTimeout(openTimer);
      });
      if (this.loadToken !== token) return;
      this.format = formatFromOpened(info);
      const plan = await this.resolvePlan(this.format);
      if (this.loadToken !== token) return;
      await this.renderer.configureOutput(plan);
      // configureOutput awaits the worklet module and checks the renderer's
      // start token internally; check our load token again here too so a
      // cancelled load neither resurrects its state nor reports completion.
      if (this.loadToken !== token) return;
      this.outputReady = true;
      // A device change can deliver a newer plan while configureOutput was
      // awaiting the worklet module; apply it instead of overwriting it with
      // the now-stale plan from before the change.
      await this.flushPendingPlan();
      if (this.loadToken !== token) return;
      this.sink("durationchange");
      this.sink("timeupdate");
      this.sink("load");
    } catch (err) {
      if (this.loadToken !== token) return;
      this.openResolve = null;
      // Failures surface through onError -> sink("error"). The open timeout has
      // no such path; report it explicitly and abort the attempted load so a
      // frame arriving later cannot leave playback silently half-configured.
      if (err instanceof Error && err.message === "AV3A open timed out") {
        LOGGER.warn({ songId: playInfo.songId }, "AV3A playback open timed out");
        this.loadToken = null;
        this.outputReady = false;
        this.pendingPlan = null;
        this.format = null;
        await this.renderer.stop().catch(() => {});
        this.sink("error", new Error("AV3A playback open timed out"));
      } else {
        LOGGER.warn({ err, songId: playInfo.songId }, "AV3A playback preparation failed");
        this.sink("error", err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  async applyRenderPlan(plan: RenderPlan): Promise<void> {
    // Always remember the latest requested plan. While loading, load() will
    // apply it as soon as the output graph exists; once ready, apply now.
    this.pendingPlan = plan;
    if (!this.outputReady) return;
    await this.flushPendingPlan();
  }

  /**
   * Apply the newest pending plan to the renderer. A call arriving while one is
   * in progress just updates `pendingPlan`; the active loop picks it up.
   */
  private async flushPendingPlan(): Promise<void> {
    if (this.applyingPlan) return;
    this.applyingPlan = true;
    try {
      while (this.pendingPlan) {
        const next = this.pendingPlan;
        this.pendingPlan = null;
        await this.renderer.applyRenderPlan(next);
      }
    } finally {
      this.applyingPlan = false;
    }
  }

  async play(): Promise<void> {
    const request = ++this.playRequestSeq;
    await this.loadReady.catch(() => {});
    if (request !== this.playRequestSeq) return;
    await this.renderer.play();
    // A pause/stop that raced the renderer's own play() was already handled by
    // the renderer's play token; do not call pause() here as it could cancel a
    // newer play request that arrived in the meantime.
    if (request !== this.playRequestSeq) return;
    this.startClock();
    this.sink("play");
    this.sink("playing");
  }

  pause(): void {
    this.playRequestSeq += 1;
    this.renderer.pause();
    this.stopClock();
    this.sink("pause");
  }

  stop(): void {
    this.playRequestSeq += 1;
    this.loadToken = null;
    this.outputReady = false;
    this.pendingPlan = null;
    this.format = null;
    this.stopClock();
    void this.renderer.stop();
    this.sink("pause");
  }

  seek(seconds: number): void {
    this.sink("seeking");
    void this.renderer.seekTo(seconds).then(() => {
      this.sink("seeked");
      if (this.renderer.isPlaying) {
        this.sink("playing");
      }
    });
  }

  private startClock(): void {
    this.stopClock();
    this.clockTime = -1;
    this.clock = window.setInterval(() => {
      // A frozen position is only re-reported while buffering; publishing it
      // would make consumers treat a stalled clock as running.
      const now = this.renderer.currentTime;
      if (now === this.clockTime) return;
      this.clockTime = now;
      this.sink("timeupdate");
    }, 250);
  }

  private stopClock(): void {
    if (this.clock !== null) {
      window.clearInterval(this.clock);
      this.clock = null;
    }
  }

  async dispose(): Promise<void> {
    this.playRequestSeq += 1;
    this.loadToken = null;
    this.outputReady = false;
    this.pendingPlan = null;
    this.stopClock();
    await this.renderer.stop().catch(() => {});
  }
}

function formatFromOpened(info: Av3aTrackInfo): AudioFormatInfo {
  const layout: ChannelLayoutId = layoutFromAv3aChannelConfig(info.channelConfig);
  return {
    sampleRate: info.sampleRate || 48_000,
    channels: info.channels,
    layout,
    sampleSize: 16,
  };
}
