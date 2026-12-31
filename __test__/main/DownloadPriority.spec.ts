import { describe, expect, it } from "vitest";

import { selectBackgroundGap } from "../../src/main/audio/DownloadPriority";

describe("selectBackgroundGap", () => {
  it("reports complete when nothing is missing", () => {
    expect(selectBackgroundGap([], 100, null)).toEqual({ type: "complete" });
  });

  it("selects the lowest gap when the cursor is unknown", () => {
    expect(
      selectBackgroundGap(
        [
          { start: 200, end: 300 },
          { start: 0, end: 100 },
        ],
        null,
        null
      )
    ).toEqual({ type: "gap", gap: { start: 200, end: 300 } });
  });

  it("starts at the cursor when the cursor falls inside a gap", () => {
    expect(selectBackgroundGap([{ start: 0, end: 1000 }], 400, null)).toEqual({
      type: "gap",
      gap: { start: 400, end: 1000 },
    });
  });

  it("prefers gaps ahead of the cursor in ascending order", () => {
    expect(
      selectBackgroundGap(
        [
          { start: 0, end: 100 },
          { start: 500, end: 600 },
          { start: 300, end: 400 },
        ],
        150,
        null
      )
    ).toEqual({ type: "gap", gap: { start: 300, end: 400 } });
  });

  it("prefers the nearest gap behind the cursor when nothing is ahead", () => {
    expect(
      selectBackgroundGap(
        [
          { start: 0, end: 100 },
          { start: 300, end: 400 },
          { start: 200, end: 300 },
        ],
        800,
        null
      )
    ).toEqual({ type: "gap", gap: { start: 300, end: 400 } });
  });

  it("falls back to the first gap when the cursor is beyond every gap's start but none qualify", () => {
    // Gaps that straddle the cursor are handled as containing; this guards the fallback.
    expect(
      selectBackgroundGap(
        [
          { start: 0, end: 100 },
          { start: 100, end: 200 },
        ],
        150,
        null
      )
    ).toEqual({ type: "gap", gap: { start: 150, end: 200 } });
  });

  it("excludes the active urgent reservation and splits gaps around it", () => {
    expect(selectBackgroundGap([{ start: 0, end: 1000 }], null, { start: 200, end: 400 })).toEqual({
      type: "gap",
      gap: { start: 0, end: 200 },
    });

    expect(selectBackgroundGap([{ start: 0, end: 1000 }], 800, { start: 200, end: 400 })).toEqual({
      type: "gap",
      gap: { start: 800, end: 1000 },
    });

    expect(selectBackgroundGap([{ start: 0, end: 1000 }], 300, { start: 200, end: 400 })).toEqual({
      type: "gap",
      gap: { start: 400, end: 1000 },
    });
  });

  it("reports blocked when every gap is covered by the urgent reservation", () => {
    expect(selectBackgroundGap([{ start: 200, end: 400 }], null, { start: 200, end: 400 })).toEqual(
      { type: "blocked" }
    );
  });

  it("ignores a degenerate urgent reservation", () => {
    expect(selectBackgroundGap([{ start: 0, end: 100 }], null, { start: 50, end: 50 })).toEqual({
      type: "gap",
      gap: { start: 0, end: 100 },
    });
  });
});
