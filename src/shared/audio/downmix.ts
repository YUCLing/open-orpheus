import {
  AV3A_SOURCE_ORDERS,
  LAYOUTS,
  getLayout,
  type ChannelLayoutId,
  type ChannelRole,
} from "./layouts";

/** Client-compatible channel trim for the stereo bed matrix. */
export const LEGACY_TRIM = 0.85;
/** Side contribution for the stereo bed matrix. */
export const LEGACY_SIDE_GAIN = LEGACY_TRIM / Math.SQRT2;

/** Per-side lookahead limiter constants (matching the official client). */
export const LIMITER_RING_LENGTH = 100;
export const LIMITER_ENVELOPE_DECAY = 0.9998999834;
export const LIMITER_CEILING = 32764.72266;
export const LIMITER_GAIN_ATTACK = 0.999;
export const LIMITER_GAIN_RELEASE = 0.001;

/** Stereo downmix gains per AV3A bed channel: [leftGain, rightGain][]. */
export const LEGACY_STEREO_GAINS: readonly [number, number][] = [
  [LEGACY_TRIM, 0], // L
  [0, LEGACY_TRIM], // R
  [LEGACY_TRIM, LEGACY_TRIM], // C
  [LEGACY_TRIM, LEGACY_TRIM], // LFE
  [LEGACY_SIDE_GAIN, -LEGACY_SIDE_GAIN], // Lss / SL
  [-LEGACY_SIDE_GAIN, LEGACY_SIDE_GAIN], // Rss / SR
  [LEGACY_SIDE_GAIN, LEGACY_SIDE_GAIN], // Lrs / BL
  [LEGACY_SIDE_GAIN, LEGACY_SIDE_GAIN], // Rrs / BR
  [LEGACY_SIDE_GAIN, 0], // Ltf / TFL
  [0, LEGACY_SIDE_GAIN], // Rtf / TFR
  [LEGACY_SIDE_GAIN, 0], // Ltb / TRL
  [0, LEGACY_SIDE_GAIN], // Rtb / TRR
];

const FOLD = Math.SQRT1_2;

function zeroMatrix(rows: number, cols: number): number[][] {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => 0));
}

export function identityMatrix(size: number): number[][] {
  const m = zeroMatrix(size, size);
  for (let i = 0; i < size; i++) m[i][i] = 1;
  return m;
}

/** Multiply `b` (rows×mid) by `a` (mid×cols). */
export function multiplyMatrix(b: number[][], a: number[][]): number[][] {
  const rows = b.length;
  const mid = a.length;
  const cols = a[0]?.length ?? 0;
  const out = zeroMatrix(rows, cols);
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < mid; k++) {
      const coefficient = b[r][k];
      if (coefficient === 0) continue;
      for (let c = 0; c < cols; c++) {
        out[r][c] += coefficient * a[k][c];
      }
    }
  }
  return out;
}

/**
 * Map AV3A decoder channel order to the canonical output order for the same
 * layout. For layouts whose source order already matches the output order this
 * is the identity matrix.
 */
export function normalizeSourceOrder(layout: ChannelLayoutId, channels: number): number[][] {
  const sourceOrder = AV3A_SOURCE_ORDERS[layout];
  const target = getLayout(layout, channels);
  if (!sourceOrder || sourceOrder.length !== channels || target.channels !== channels) {
    return identityMatrix(channels);
  }
  const m = zeroMatrix(channels, channels);
  const targetRoleIndex = new Map<ChannelRole, number>();
  target.roles.forEach((role, index) => targetRoleIndex.set(role, index));
  for (let src = 0; src < channels; src++) {
    const role = sourceOrder[src];
    const out = targetRoleIndex.get(role);
    if (out !== undefined) m[out][src] = 1;
  }
  return m;
}

function roleIndex(layout: ChannelLayoutId, channels: number): Map<ChannelRole, number> {
  const map = new Map<ChannelRole, number>();
  getLayout(layout, channels).roles.forEach((role, index) => {
    if (!map.has(role)) map.set(role, index);
  });
  return map;
}

interface FoldStep {
  readonly from: ChannelLayoutId;
  readonly to: ChannelLayoutId;
  /** Extra source→target role folds beyond pass-through roles by name. */
  readonly folds: readonly [ChannelRole, ChannelRole, number][];
}

/** Reduction chain for the supported direct-output layouts. */
const FOLD_STEPS: readonly FoldStep[] = [
  {
    from: "7.1.4",
    to: "7.1",
    folds: [
      ["TFL", "L", FOLD],
      ["TFR", "R", FOLD],
      ["TRL", "BL", FOLD],
      ["TRR", "BR", FOLD],
    ],
  },
  {
    from: "7.1",
    to: "5.1",
    folds: [
      ["BL", "SL", FOLD],
      ["BR", "SR", FOLD],
    ],
  },
  {
    from: "5.1",
    to: "4.0",
    folds: [
      ["C", "L", FOLD],
      ["C", "R", FOLD],
    ],
  },
  {
    from: "4.0",
    to: "stereo",
    folds: [
      ["L", "L", 0.5],
      ["SL", "L", 0.5],
      ["R", "R", 0.5],
      ["SR", "R", 0.5],
    ],
  },
];

function foldMatrix(step: FoldStep): number[][] {
  const source = getLayout(step.from);
  const target = getLayout(step.to);
  const sourceIndex = roleIndex(step.from, source.channels);
  const targetIndex = roleIndex(step.to, target.channels);
  const m = zeroMatrix(target.channels, source.channels);

  // Pass through roles that exist in both layouts at unity, except roles that
  // are explicitly folded or deliberately dropped.
  const foldedFrom = new Set(step.folds.map(([from]) => from));
  for (const [role, srcIdx] of sourceIndex) {
    if (foldedFrom.has(role)) continue;
    const dstIdx = targetIndex.get(role);
    if (dstIdx !== undefined) m[dstIdx][srcIdx] = 1;
  }
  for (const [fromRole, toRole, gain] of step.folds) {
    const srcIdx = sourceIndex.get(fromRole);
    const dstIdx = targetIndex.get(toRole);
    if (srcIdx === undefined || dstIdx === undefined) continue;
    m[dstIdx][srcIdx] += gain;
  }
  return m;
}

const FOLD_MATRICES = new Map<string, number[][]>();
for (const step of FOLD_STEPS) {
  FOLD_MATRICES.set(`${step.from}>${step.to}`, foldMatrix(step));
}

/** Ordered reduction chain from `from` to `to` for supported layouts. */
const REDUCTION_CHAIN: readonly ChannelLayoutId[][] = [
  ["mono", "stereo"],
  ["stereo"],
  ["4.0", "stereo"],
  ["5.1", "4.0", "stereo"],
  ["7.1", "5.1", "4.0", "stereo"],
  ["7.1.4", "7.1", "5.1", "4.0", "stereo"],
];

function chainFor(layout: ChannelLayoutId): readonly ChannelLayoutId[] {
  return REDUCTION_CHAIN.find((chain) => chain[0] === layout) ?? [layout];
}

/** Matrix from canonical `from` order to canonical `to` order (no AV3A order). */
export function canonicalDownmixMatrix(from: ChannelLayoutId, to: ChannelLayoutId): number[][] {
  if (from === to) return identityMatrix(getLayout(from).channels);
  const chain = chainFor(from);
  const start = chain.indexOf(from);
  const end = chain.indexOf(to);
  if (start < 0 || end < 0 || end < start) {
    // Unsupported pair: fall back to silence-safe stereo identity.
    return zeroMatrix(getLayout(to).channels, getLayout(from).channels);
  }
  let matrix = identityMatrix(getLayout(from).channels);
  for (let i = start; i < end; i++) {
    const key = `${chain[i]}>${chain[i + 1]}`;
    const step = FOLD_MATRICES.get(key);
    if (!step) return matrix;
    matrix = multiplyMatrix(step, matrix);
  }
  return matrix;
}

/** Stereo downmix matrix using the legacy AV3A bed gains. */
export function legacyStereoMatrix(channels: number): number[][] {
  const matrix = zeroMatrix(2, channels);
  for (let c = 0; c < channels; c++) {
    const gains = LEGACY_STEREO_GAINS[Math.min(c, LEGACY_STEREO_GAINS.length - 1)];
    if (!gains) continue;
    matrix[0][c] = gains[0];
    matrix[1][c] = gains[1];
  }
  return matrix;
}

/**
 * Full source→output matrix for one render plan.
 *
 * Source channels are in AV3A decoder order for `sourceLayout`. Stereo output
 * preserves the legacy stereo matrix for multichannel sources (no regress on
 * the official client behavior); mono duplicates into stereo; quad uses the
 * Web Audio quad→stereo formula.
 */
export function buildDownmixMatrix(
  sourceLayout: ChannelLayoutId,
  sourceChannels: number,
  outputChannels: number,
  outputLayout: ChannelLayoutId
): number[][] {
  if (outputLayout === "stereo" && outputChannels === 2) {
    if (sourceChannels === 1) {
      return [[1], [1]];
    }
    if (sourceChannels === 2) {
      return identityMatrix(2);
    }
    if (sourceLayout === "4.0" && sourceChannels === 4) {
      return canonicalDownmixMatrix("4.0", "stereo");
    }
    return legacyStereoMatrix(sourceChannels);
  }

  const normalize = normalizeSourceOrder(sourceLayout, sourceChannels);
  if (outputLayout === sourceLayout && outputChannels === sourceChannels) {
    return normalize;
  }
  const downmix = canonicalDownmixMatrix(sourceLayout, outputLayout);
  if (
    downmix.length !== outputChannels ||
    (sourceChannels > 0 && downmix[0]?.length !== sourceChannels)
  ) {
    return normalize;
  }
  return multiplyMatrix(downmix, normalize);
}

/**
 * Stereo capture matrix for a source node whose output is already in the
 * canonical channel order of `layout` (the renderer's post-conversion node).
 *
 * Unlike {@link buildDownmixMatrix}, this does not assume AV3A decoder channel
 * order: by the time the capture tap sees a multichannel node, the renderer has
 * already reordered (and possibly downmixed) the channels. Returns null for a
 * stereo/mono node (no matrix needed: L/R pass-through is the stereo layout).
 */
export function stereoCaptureMatrix(layout: ChannelLayoutId, channels: number): number[][] | null {
  if (channels <= 2) return null;
  const info = getLayout(layout, channels);
  if (layout !== "discrete" && info.roles.length === channels) {
    // The node is in canonical layout order. Map each role to the index the
    // client-compatible legacy stereo gains expect for the AV3A bed, so the
    // capture mixdown matches the stereo playback matrix.
    const bedOrder = AV3A_SOURCE_ORDERS[layout];
    if (bedOrder && bedOrder.length === channels) {
      const bedIndex = new Map<ChannelRole, number>();
      bedOrder.forEach((role, index) => bedIndex.set(role, index));
      const matrix = zeroMatrix(2, channels);
      for (let c = 0; c < channels; c++) {
        const role = info.roles[c];
        const idx = bedIndex.get(role);
        if (idx === undefined) continue;
        const gains = LEGACY_STEREO_GAINS[Math.min(idx, LEGACY_STEREO_GAINS.length - 1)];
        if (!gains) continue;
        matrix[0][c] = gains[0];
        matrix[1][c] = gains[1];
      }
      return matrix;
    }
  }
  return legacyStereoMatrix(channels);
}

/** Whether the matrix is a pure identity permutation (no gain changes). */
export function isPermutationMatrix(matrix: number[][]): boolean {
  for (const row of matrix) {
    let sum = 0;
    for (const value of row) {
      if (value !== 0 && value !== 1) return false;
      sum += value;
    }
    if (sum !== 1) return false;
  }
  return true;
}

/** Exported for layout validation in tests/negotiation. */
export const SUPPORTED_SOURCE_LAYOUTS = new Set<ChannelLayoutId>(
  Object.keys(LAYOUTS).filter(
    (id) => LAYOUTS[id as ChannelLayoutId].directSource
  ) as ChannelLayoutId[]
);
