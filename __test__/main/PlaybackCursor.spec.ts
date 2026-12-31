import { beforeEach, describe, expect, it } from "vitest";

import { installLoggerStub } from "../helpers/globals";

const logger = installLoggerStub();

import PlaybackCursor, {
  CURSOR_MATCH_TOLERANCE_BYTES,
  PENDING_SEEK_MATCH_BYTES,
} from "../../src/main/audio/PlaybackCursor";

const TOTAL = 10 * 1024 * 1024;

function cursorWith(total = TOTAL) {
  return new PlaybackCursor(() => total);
}

describe("PlaybackCursor", () => {
  beforeEach(() => {
    logger.debug.mockClear();
  });

  it("starts unknown", () => {
    expect(cursorWith().cursor).toBeNull();
  });

  it("initializes at the start without reporting a seek", () => {
    const cursor = cursorWith();

    expect(cursor.observeReadStart(0, 1024)).toEqual({
      kind: "confirmed",
      confirmedSeek: false,
    });
    expect(cursor.cursor).toBe(0);
  });

  it("does not confirm a single far read", () => {
    const cursor = cursorWith();
    const start = 4 * 1024 * 1024;

    expect(cursor.observeReadStart(start, start + 256 * 1024)).toEqual({
      kind: "pending",
      confirmedSeek: false,
    });
    expect(cursor.cursor).toBeNull();
  });

  it("confirms a far position when a different nearby read follows", () => {
    const cursor = cursorWith();
    const start = 4 * 1024 * 1024;

    expect(cursor.observeReadStart(start, start + 64 * 1024)).toEqual({
      kind: "pending",
      confirmedSeek: false,
    });
    expect(cursor.observeReadStart(start + 64 * 1024, start + 128 * 1024)).toEqual({
      kind: "confirmed",
      confirmedSeek: true,
    });
    expect(cursor.cursor).toBe(start + 64 * 1024);
  });

  it("does not confirm when the exact same range is repeated", () => {
    const cursor = cursorWith();
    const start = 4 * 1024 * 1024;

    expect(cursor.observeReadStart(start, start + 64 * 1024).kind).toBe("pending");
    expect(cursor.observeReadStart(start, start + 64 * 1024)).toEqual({
      kind: "pending",
      confirmedSeek: false,
    });
    expect(cursor.cursor).toBeNull();
  });

  it("ignores repeated probe retries until a different nearby read arrives", () => {
    const cursor = cursorWith();
    const start = 6 * 1024 * 1024;

    for (let i = 0; i < 5; i += 1) {
      expect(cursor.observeReadStart(start, start + 1024 * 1024).kind).toBe("pending");
    }
    expect(cursor.cursor).toBeNull();

    expect(cursor.observeReadStart(start + 1024 * 1024, start + 2 * 1024 * 1024)).toEqual({
      kind: "confirmed",
      confirmedSeek: true,
    });
    expect(cursor.cursor).toBe(start + 1024 * 1024);
  });

  it("requires the confirming read to be near the pending position", () => {
    const cursor = cursorWith();
    const pending = 4 * 1024 * 1024;

    cursor.observeReadStart(pending, pending + 4096);
    expect(
      cursor.observeReadStart(
        pending + PENDING_SEEK_MATCH_BYTES * 2,
        pending + PENDING_SEEK_MATCH_BYTES * 2 + 4096
      )
    ).toEqual({ kind: "pending", confirmedSeek: false });
    expect(cursor.cursor).toBeNull();
  });

  it("replaces a pending candidate with a different far read", () => {
    const cursor = cursorWith();
    const first = 2 * 1024 * 1024;
    const second = 5 * 1024 * 1024;

    expect(cursor.observeReadStart(first, first + 4096).kind).toBe("pending");
    expect(cursor.observeReadStart(second, second + 4096).kind).toBe("pending");
    expect(cursor.cursor).toBeNull();
    // The replaced candidate no longer confirms anything; the surviving one does.
    expect(cursor.observeReadStart(second + 4096, second + 8192)).toEqual({
      kind: "confirmed",
      confirmedSeek: true,
    });
    expect(cursor.cursor).toBe(second + 4096);
  });

  it("treats reads within tolerance as continuation, not a seek", () => {
    const cursor = cursorWith();
    const start = 1024 * 1024;
    cursor.observeReadStart(start, start + 128 * 1024);
    cursor.observeReadStart(start + 128 * 1024, start + 256 * 1024);
    cursor.observeProgress(start + 256 * 1024);

    const next = start + 256 * 1024 + 4096;
    expect(cursor.observeReadStart(next, next + 128 * 1024).confirmedSeek).toBe(false);
    expect(cursor.cursor).toBe(next);

    const backwards = next - CURSOR_MATCH_TOLERANCE_BYTES;
    expect(cursor.observeReadStart(backwards, backwards + 128 * 1024).confirmedSeek).toBe(false);
    expect(cursor.cursor).toBe(next);
  });

  it("confirms large forward and backward jumps on the second nearby read", () => {
    const cursor = cursorWith();
    const start = 1024 * 1024;
    cursor.observeReadStart(start, start + 128 * 1024);
    cursor.observeReadStart(start + 128 * 1024, start + 256 * 1024);

    const forward = 6 * 1024 * 1024;
    expect(cursor.observeReadStart(forward, forward + 128 * 1024).kind).toBe("pending");
    expect(cursor.observeReadStart(forward + 128 * 1024, forward + 256 * 1024)).toEqual({
      kind: "confirmed",
      confirmedSeek: true,
    });
    expect(cursor.cursor).toBe(forward + 128 * 1024);

    const backward = 512 * 1024;
    expect(cursor.observeReadStart(backward, backward + 128 * 1024).kind).toBe("pending");
    expect(cursor.observeReadStart(backward + 128 * 1024, backward + 256 * 1024)).toEqual({
      kind: "confirmed",
      confirmedSeek: true,
    });
    expect(cursor.cursor).toBe(backward + 128 * 1024);
  });

  it("advances the cursor with consumed progress and clamps to the total", () => {
    const cursor = cursorWith(2 * 1024 * 1024);
    cursor.observeReadStart(0, 100);

    cursor.observeProgress(500);
    expect(cursor.cursor).toBe(500);

    cursor.observeProgress(400);
    expect(cursor.cursor).toBe(500);

    cursor.observeProgress(10 * 1024 * 1024);
    expect(cursor.cursor).toBe(2 * 1024 * 1024);

    cursor.observeProgress(NaN);
    expect(cursor.cursor).toBe(2 * 1024 * 1024);
  });

  it("ignores reads and progress before the total length is known", () => {
    const cursor = cursorWith(0);

    expect(cursor.observeReadStart(100, 200)).toEqual({
      kind: "ignored",
      confirmedSeek: false,
    });
    cursor.observeProgress(100);
    expect(cursor.cursor).toBeNull();
  });

  it("clamps observed reads to the total length", () => {
    const cursor = cursorWith(1024 * 1024);
    const start = 1024 * 1024 - 256 * 1024;

    expect(cursor.observeReadStart(start, 10 * 1024 * 1024).kind).toBe("pending");
    expect(cursor.observeReadStart(start + 1024, 10 * 1024 * 1024).kind).toBe("confirmed");
    expect(cursor.cursor).toBe(start + 1024);
    cursor.observeProgress(10 * 1024 * 1024);
    expect(cursor.cursor).toBe(1024 * 1024);
  });
});
