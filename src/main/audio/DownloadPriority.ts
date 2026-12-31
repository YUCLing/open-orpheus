/**
 * Background gap selection for the progressive downloader.
 *
 * Given the currently missing byte intervals, the inferred playback cursor,
 * and the range reserved by an active urgent read, pick the next gap the
 * background worker should fetch.
 */

export type ByteGap = {
  start: number;
  end: number;
};

export type BackgroundGapSelection =
  | { type: "gap"; gap: ByteGap }
  | { type: "blocked" }
  | { type: "complete" };

export function selectBackgroundGap(
  gaps: readonly ByteGap[],
  cursor: number | null,
  activeUrgentRange: ByteGap | null
): BackgroundGapSelection {
  if (gaps.length === 0) return { type: "complete" };

  const eligible = excludeActiveUrgentRange(gaps, activeUrgentRange);
  if (eligible.length === 0) return { type: "blocked" };

  if (cursor === null) {
    return { type: "gap", gap: { ...eligible[0]! } };
  }

  const containing = eligible.find((gap) => gap.start <= cursor && cursor < gap.end);
  if (containing) {
    return { type: "gap", gap: { start: cursor, end: containing.end } };
  }

  let nextAhead: ByteGap | null = null;
  for (const gap of eligible) {
    if (gap.start < cursor) continue;
    if (nextAhead === null || gap.start < nextAhead.start) {
      nextAhead = gap;
    }
  }
  if (nextAhead) {
    return { type: "gap", gap: { ...nextAhead } };
  }

  let nearestBehind: ByteGap | null = null;
  for (const gap of eligible) {
    if (gap.end > cursor) continue;
    if (nearestBehind === null || gap.end > nearestBehind.end) {
      nearestBehind = gap;
    }
  }
  if (nearestBehind) {
    return { type: "gap", gap: { ...nearestBehind } };
  }

  return { type: "gap", gap: { ...eligible[0]! } };
}

function excludeActiveUrgentRange(
  gaps: readonly ByteGap[],
  activeUrgentRange: ByteGap | null
): ByteGap[] {
  if (!activeUrgentRange || activeUrgentRange.end <= activeUrgentRange.start) {
    return gaps.map((gap) => ({ ...gap }));
  }

  const reservedStart = activeUrgentRange.start;
  const reservedEnd = activeUrgentRange.end;
  const eligible: ByteGap[] = [];

  for (const gap of gaps) {
    if (gap.end <= reservedStart || gap.start >= reservedEnd) {
      eligible.push({ ...gap });
      continue;
    }

    if (gap.start < reservedStart) {
      eligible.push({ start: gap.start, end: Math.min(gap.end, reservedStart) });
    }

    if (gap.end > reservedEnd) {
      eligible.push({ start: Math.max(gap.start, reservedEnd), end: gap.end });
    }
  }

  return eligible;
}
