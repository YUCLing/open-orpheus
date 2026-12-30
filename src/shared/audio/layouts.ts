/**
 * Channel-layout metadata shared by the main, preload and renderer layers.
 *
 * A layout describes the meaning of each channel, not just how many channels
 * there are: 8 channels can be 7.1 or 5.1.2, and 10 can be 5.1.4 or 7.1.2.
 */

export type ChannelRole =
  | "L"
  | "R"
  | "C"
  | "LFE"
  | "SL"
  | "SR"
  | "BL"
  | "BR"
  | "TFL"
  | "TFR"
  | "TRL"
  | "TRR"
  | "unknown";

export type ChannelLayoutId =
  | "mono"
  | "stereo"
  | "4.0"
  | "5.1"
  | "7.1"
  | "5.1.2"
  | "5.1.4"
  | "7.1.2"
  | "7.1.4"
  | "10.2"
  | "22.2"
  | "HOA1"
  | "HOA2"
  | "HOA3"
  | "discrete";

export type ChannelInterpretation = "speakers" | "discrete";

export interface ChannelLayoutInfo {
  readonly id: ChannelLayoutId;
  readonly channels: number;
  /** Channel roles in canonical output order. */
  readonly roles: readonly ChannelRole[];
  readonly interpretation: ChannelInterpretation;
  /** Whether this layout is a first-class multichannel output target. */
  readonly directOutput: boolean;
  /** Whether this layout can be directly taken from an AV3A source. */
  readonly directSource: boolean;
}

/** Layouts the renderer can directly output, ordered best → fallback. */
export const OUTPUT_LAYOUT_PRIORITY: readonly ChannelLayoutId[] = ["7.1.4", "7.1", "5.1", "4.0"];

export const LAYOUTS: Readonly<Record<ChannelLayoutId, ChannelLayoutInfo>> = {
  mono: {
    id: "mono",
    channels: 1,
    roles: ["L"],
    interpretation: "speakers",
    directOutput: false,
    directSource: true,
  },
  stereo: {
    id: "stereo",
    channels: 2,
    roles: ["L", "R"],
    interpretation: "speakers",
    directOutput: true,
    directSource: true,
  },
  "4.0": {
    id: "4.0",
    channels: 4,
    roles: ["L", "R", "SL", "SR"],
    interpretation: "speakers",
    directOutput: true,
    directSource: true,
  },
  "5.1": {
    id: "5.1",
    channels: 6,
    roles: ["L", "R", "C", "LFE", "SL", "SR"],
    interpretation: "speakers",
    directOutput: true,
    directSource: true,
  },
  "7.1": {
    id: "7.1",
    channels: 8,
    roles: ["L", "R", "C", "LFE", "BL", "BR", "SL", "SR"],
    interpretation: "speakers",
    directOutput: true,
    directSource: true,
  },
  "5.1.2": {
    id: "5.1.2",
    channels: 8,
    roles: ["L", "R", "C", "LFE", "SL", "SR", "TFL", "TFR"],
    interpretation: "speakers",
    directOutput: false,
    directSource: false,
  },
  "5.1.4": {
    id: "5.1.4",
    channels: 10,
    roles: ["L", "R", "C", "LFE", "SL", "SR", "TFL", "TFR", "TRL", "TRR"],
    interpretation: "speakers",
    directOutput: false,
    directSource: false,
  },
  "7.1.2": {
    id: "7.1.2",
    channels: 10,
    roles: ["L", "R", "C", "LFE", "BL", "BR", "SL", "SR", "TFL", "TFR"],
    interpretation: "speakers",
    directOutput: false,
    directSource: false,
  },
  "7.1.4": {
    id: "7.1.4",
    channels: 12,
    roles: ["L", "R", "C", "LFE", "BL", "BR", "SL", "SR", "TFL", "TFR", "TRL", "TRR"],
    interpretation: "speakers",
    directOutput: true,
    directSource: true,
  },
  "10.2": {
    id: "10.2",
    channels: 12,
    roles: Array.from({ length: 12 }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
  "22.2": {
    id: "22.2",
    channels: 24,
    roles: Array.from({ length: 24 }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
  HOA1: {
    id: "HOA1",
    channels: 4,
    roles: Array.from({ length: 4 }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
  HOA2: {
    id: "HOA2",
    channels: 9,
    roles: Array.from({ length: 9 }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
  HOA3: {
    id: "HOA3",
    channels: 16,
    roles: Array.from({ length: 16 }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
  discrete: {
    id: "discrete",
    channels: 0,
    roles: [],
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  },
};

/**
 * AV3A decoder channel order for the layouts we consume directly. The 12-bed
 * order matches the existing client-compatible stereo matrix: L, R, C, LFE,
 * Lss, Rss, Lrs, Rrs, TFL, TFR, TRL, TRR.
 */
export const AV3A_SOURCE_ORDERS: Readonly<Record<string, readonly ChannelRole[]>> = {
  mono: ["L"],
  stereo: ["L", "R"],
  "4.0": ["L", "R", "SL", "SR"],
  "5.1": ["L", "R", "C", "LFE", "SL", "SR"],
  "7.1": ["L", "R", "C", "LFE", "SL", "SR", "BL", "BR"],
  "7.1.4": ["L", "R", "C", "LFE", "SL", "SR", "BL", "BR", "TFL", "TFR", "TRL", "TRR"],
};

/** Map a layout id to its metadata, falling back to a discrete description. */
export function getLayout(id: ChannelLayoutId, fallbackChannels = 0): ChannelLayoutInfo {
  const layout = LAYOUTS[id];
  if (layout) return layout;
  return {
    id,
    channels: fallbackChannels,
    roles: Array.from({ length: fallbackChannels }, () => "unknown" as ChannelRole),
    interpretation: "discrete",
    directOutput: false,
    directSource: false,
  };
}

/** Layout ids that correspond to real decoder channel-configuration names. */
const CHANNEL_LAYOUT_IDS = new Set<string>(
  (Object.keys(LAYOUTS) as ChannelLayoutId[]).filter((id) => id !== "discrete")
);

/**
 * Map an AV3A decoder channel-configuration name to a layout id.
 *
 * The decoder reports `ChannelConfig`'s display name, which is exactly the
 * `ChannelLayoutId` spelling (mono, stereo, 4.0, 5.1, 7.1, 7.1.4, …). Unknown
 * or missing names fall back to `discrete`.
 */
export function layoutFromAv3aChannelConfig(value: string | null | undefined): ChannelLayoutId {
  return value && CHANNEL_LAYOUT_IDS.has(value) ? (value as ChannelLayoutId) : "discrete";
}

/** Layout id for a channel count when no container/decoder metadata is known. */
export function layoutFromChannelCount(channels: number): ChannelLayoutId {
  switch (channels) {
    case 1:
      return "mono";
    case 2:
      return "stereo";
    case 4:
      return "4.0";
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return "discrete";
  }
}
