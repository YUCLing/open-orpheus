import { buildDownmixMatrix, isPermutationMatrix } from "./downmix";
import { LAYOUTS, OUTPUT_LAYOUT_PRIORITY, getLayout, type ChannelLayoutId } from "./layouts";
import type { AudioFormatInfo, OutputCapability, RenderPlan, RenderPlanOutput } from "./types";

/**
 * Choose the best output layout for `source` on a destination with `capability`.
 *
 * Rules:
 * - Directly supported source layouts are mono/stereo/4.0/5.1/7.1/7.1.4.
 * - Mono and stereo always output stereo (never silently upmix).
 * - Multichannel sources pick the best layout <= source channels and <= device
 *   max channels, priority 7.1.4 → 7.1 → 5.1 → 4.0 → stereo.
 * - Unsupported known layouts (HOA, 10.2, …) fall back to stereo.
 * - An unknown ("discrete") source with more than 6 channels may play discrete
 *   at its own channel count if the device supports it, otherwise stereo.
 */
export function negotiateRenderPlan(
  source: AudioFormatInfo,
  capability: OutputCapability
): RenderPlan {
  const maxChannels = Math.max(0, Math.floor(capability.maxChannels || 0));
  const sourceChannels = Math.max(1, Math.floor(source.channels || 0));
  const sourceLayout = source.layout;

  const stereoPlan = (conversion: RenderPlan["conversion"], matrix: number[][]): RenderPlan => {
    const output: RenderPlanOutput = {
      layout: "stereo",
      channels: 2,
      interpretation: "speakers",
    };
    return {
      source: { ...source, channels: sourceChannels, layout: sourceLayout },
      output,
      conversion,
      matrix,
      workletChannels: 2,
      effects: "normal",
    };
  };

  const make = (
    output: RenderPlanOutput,
    conversion: RenderPlan["conversion"],
    matrix: number[][]
  ): RenderPlan => ({
    source: { ...source, channels: sourceChannels, layout: sourceLayout },
    output,
    conversion,
    matrix,
    workletChannels: output.channels,
    effects: output.channels > 2 ? "bypass" : "normal",
  });

  // Known source layouts that we do not decode to a direct layout: fall back.
  const sourceInfo = LAYOUTS[sourceLayout];
  const isDirectSource =
    sourceInfo?.directSource === true && sourceInfo.channels === sourceChannels;

  if (!isDirectSource) {
    if (sourceLayout === "discrete" && sourceChannels > 6 && maxChannels >= sourceChannels) {
      const output: RenderPlanOutput = {
        layout: "discrete",
        channels: sourceChannels,
        interpretation: "discrete",
      };
      return make(output, "identity", identity(sourceChannels));
    }
    // stereo downmix of unknown channel count uses the legacy stereo matrix.
    return stereoPlan("legacy-stereo", buildDownmixMatrix("discrete", sourceChannels, 2, "stereo"));
  }

  if (sourceLayout === "mono" || sourceLayout === "stereo") {
    const matrix = buildDownmixMatrix(sourceLayout, sourceChannels, 2, "stereo");
    return stereoPlan(sourceLayout === "mono" ? "downmix" : "identity", matrix);
  }

  // Multichannel source: choose direct output layout <= source and <= device.
  let chosen: ChannelLayoutId | null = null;
  for (const candidate of OUTPUT_LAYOUT_PRIORITY) {
    const layout = getLayout(candidate);
    if (layout.channels > sourceChannels) continue;
    if (layout.channels > maxChannels) continue;
    chosen = candidate;
    break;
  }

  if (!chosen) {
    return stereoPlan(
      "legacy-stereo",
      buildDownmixMatrix(sourceLayout, sourceChannels, 2, "stereo")
    );
  }

  const outputInfo = getLayout(chosen);
  const output: RenderPlanOutput = {
    layout: chosen,
    channels: outputInfo.channels,
    interpretation: outputInfo.interpretation,
  };
  const matrix = buildDownmixMatrix(sourceLayout, sourceChannels, outputInfo.channels, chosen);
  const conversion: RenderPlan["conversion"] =
    chosen === sourceLayout ? (isPermutationMatrix(matrix) ? "identity" : "downmix") : "downmix";
  return make(output, conversion, matrix);
}

function identity(size: number): number[][] {
  return Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => (r === c ? 1 : 0))
  );
}
