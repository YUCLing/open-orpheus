import { negotiateRenderPlan } from "@shared/audio/negotiate";
import type { AudioFormatInfo, OutputCapability, RenderPlan } from "@shared/audio/types";
import type { PlaybackBackend } from "../PlaybackBackend";
import type AudioEffectManager from "../AudioEffectManager";

/** Minimum destination channel count that counts as immersive surround support. */
export const MIN_IMMERSIVE_OUTPUT_CHANNELS = 6;

/**
 * Owns output-device capability, RenderPlan negotiation, destination
 * configuration, effect policy, and support-change notifications. `Player`
 * remains the public facade; backends hand it source formats and receive the
 * resolved plan.
 */
export class AudioOutputCoordinator {
  private readonly ctx: AudioContext;
  private readonly effects: AudioEffectManager;
  private readonly listeners = new Set<(supported: boolean) => void>();
  private current: RenderPlan | null = null;
  private lastSupported: boolean | null = null;

  constructor(ctx: AudioContext, effects: AudioEffectManager) {
    this.ctx = ctx;
    this.effects = effects;
  }

  get capability(): OutputCapability {
    const destination = this.ctx.destination as AudioDestinationNode & {
      maxChannelCount?: number;
    };
    const max = destination.maxChannelCount;
    return {
      maxChannels: typeof max === "number" && max > 0 ? max : 2,
      sampleRate: this.ctx.sampleRate || 48_000,
    };
  }

  get currentPlan(): RenderPlan | null {
    return this.current;
  }

  /** Whether the current sink looks capable of immersive multichannel output. */
  get immersiveSupported(): boolean {
    return this.capability.maxChannels >= MIN_IMMERSIVE_OUTPUT_CHANNELS;
  }

  onSupportChange(listener: (supported: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Negotiate a plan for `source` against the current output capability. */
  resolve(source: AudioFormatInfo): RenderPlan {
    return negotiateRenderPlan(source, this.capability);
  }

  /**
   * Negotiate and immediately configure the destination + effect policy for
   * `source` (before a backend creates its output node). The backend applies
   * its own graph afterwards via `apply`.
   */
  prepare(source: AudioFormatInfo): RenderPlan {
    const plan = this.resolve(source);
    const active = this.applyDestination(plan);
    this.effects.applyRenderPlan(active);
    this.current = active;
    this.emitSupportIfChanged();
    return active;
  }

  /** Re-read sink capability and notify listeners if support changed. */
  notifyCapability(): void {
    this.emitSupportIfChanged();
  }

  /**
   * Apply the plan to the destination, effects, and backend output. On a
   * destination-assignment failure (capability changed since negotiation),
   * re-read capability and fall back through negotiated layouts, ending in
   * stereo when nothing else works.
   */
  async apply(plan: RenderPlan, backend: PlaybackBackend): Promise<RenderPlan> {
    let active = this.applyDestination(plan);
    this.effects.applyRenderPlan(active);
    this.current = active;
    try {
      await backend.applyRenderPlan(active);
    } catch (err) {
      LOGGER.warn({ err }, "Backend failed to apply render plan; retrying stereo");
      active = this.stereoFallback(active.source);
      this.effects.applyRenderPlan(active);
      this.current = active;
      await backend.applyRenderPlan(active).catch(() => {});
    }
    this.emitSupportIfChanged();
    return active;
  }

  /** Re-negotiate for the active backend after a sink/device change. */
  async refresh(backend: PlaybackBackend): Promise<RenderPlan | null> {
    const source = backend.sourceFormat;
    if (!source) {
      this.emitSupportIfChanged();
      return null;
    }
    const plan = this.prepare(source);
    return await this.apply(plan, backend);
  }

  private applyDestination(plan: RenderPlan): RenderPlan {
    const destination = this.ctx.destination;
    const max = this.capability.maxChannels;
    const target = Math.min(plan.output.channels, max);
    if (target !== plan.output.channels) {
      // A stereo plan cannot shrink further. This happens when the device
      // reports fewer than 2 channels (maxChannelCount < 2), where negotiation
      // still resolves to stereo. Apply the stereo plan as-is instead of
      // recursing forever.
      if (plan.output.channels <= 2) {
        try {
          destination.channelCountMode = "explicit";
          destination.channelInterpretation = "speakers";
          destination.channelCount = Math.max(1, target);
        } catch (err) {
          LOGGER.warn({ err, max }, "Destination rejected channel count; leaving as-is");
        }
        return plan;
      }
      // Capability shrank since negotiation: pick a fitting standard layout
      // (now <= max, so it terminates on the next pass).
      const fallback = negotiateRenderPlan(plan.source, this.capability);
      return this.applyDestination(fallback);
    }
    // Web Audio only guarantees speaker-layout mixing through 5.1; wider
    // layouts are mapped channel-for-channel as discrete outputs.
    const interpretation = plan.output.channels > 6 ? "discrete" : plan.output.interpretation;
    const applied: RenderPlan = {
      ...plan,
      output: { ...plan.output, interpretation },
    };
    try {
      destination.channelCountMode = "explicit";
      destination.channelInterpretation = interpretation;
      if (destination.channelCount !== applied.output.channels) {
        destination.channelCount = applied.output.channels;
      }
    } catch (err) {
      LOGGER.warn({ err, requested: plan.output.channels }, "Destination rejected channel count");
      const stereo = this.stereoFallback(plan.source);
      try {
        destination.channelCount = stereo.output.channels;
        destination.channelInterpretation = "speakers";
      } catch {
        // Leave the destination as-is; rendering still uses the stereo graph.
      }
      return stereo;
    }
    return applied;
  }

  private stereoFallback(source: AudioFormatInfo): RenderPlan {
    return negotiateRenderPlan(source, { maxChannels: 2, sampleRate: this.capability.sampleRate });
  }

  private emitSupportIfChanged(): void {
    const supported = this.immersiveSupported;
    if (supported === this.lastSupported) return;
    this.lastSupported = supported;
    for (const listener of this.listeners) listener(supported);
  }
}
