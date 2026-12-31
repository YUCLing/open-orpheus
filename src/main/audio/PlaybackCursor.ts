/**
 * Heuristic playback-demand position for a progressive download.
 *
 * The scheduler only observes byte-range reads, not transport state. This
 * class turns those reads into a cursor (the byte the consumer needs next):
 *
 *  - a read near byte 0 means playback started at the beginning;
 *  - a read adjacent to / overlapping the confirmed cursor continues it;
 *  - a far read is only a candidate until a different nearby read confirms
 *    that the consumer is really reading there. Repeating the exact same range
 *    (a probe retry) is not new evidence, so metadata/tail probes never retarget
 *    background work;
 *  - progress within a confirmed demand region advances the cursor.
 */

export const CURSOR_MATCH_TOLERANCE_BYTES = 64 * 1024;
export const PENDING_SEEK_MATCH_BYTES = 1024 * 1024;

export type CursorObservationKind = "confirmed" | "pending" | "ignored";

export type CursorObservation = {
  kind: CursorObservationKind;
  confirmedSeek: boolean;
};

type PendingCandidate = {
  start: number;
  end: number;
};

export default class PlaybackCursor {
  private _cursor: number | null = null;
  private pendingSeek: PendingCandidate | null = null;

  constructor(private readonly getTotalLength: () => number) {}

  get cursor(): number | null {
    return this._cursor;
  }

  observeReadStart(start: number, end: number): CursorObservation {
    const range = this.clampRange(start, end);
    if (!range) return { kind: "ignored", confirmedSeek: false };

    if (
      this._cursor !== null &&
      Math.abs(range.start - this._cursor) <= CURSOR_MATCH_TOLERANCE_BYTES
    ) {
      this._cursor = Math.max(this._cursor, range.start);
      this.pendingSeek = null;
      return { kind: "confirmed", confirmedSeek: false };
    }

    if (this._cursor === null && range.start <= CURSOR_MATCH_TOLERANCE_BYTES) {
      this._cursor = range.start;
      this.pendingSeek = null;
      LOGGER.debug({ start: range.start }, "Playback cursor initialized at stream start");
      return { kind: "confirmed", confirmedSeek: false };
    }

    if (this.isPendingConfirmation(range)) {
      this._cursor = range.start;
      this.pendingSeek = null;
      LOGGER.debug({ start: range.start }, "Playback cursor confirmed by nearby read");
      return { kind: "confirmed", confirmedSeek: true };
    }

    this.pendingSeek = range;
    return { kind: "pending", confirmedSeek: false };
  }

  /** Advance the cursor within a confirmed playback-demand region. */
  observeProgress(byteEnd: number): void {
    if (this._cursor === null) return;
    if (!Number.isFinite(byteEnd)) return;

    const totalLength = this.getTotalLength();
    if (!Number.isFinite(totalLength) || totalLength <= 0) return;

    const clamped = clamp(Math.trunc(byteEnd), 0, totalLength);
    if (clamped > this._cursor) {
      this._cursor = clamped;
    }
  }

  /**
   * A pending candidate is confirmed only by a *different* range that is
   * adjacent to it. Repeating the identical range is how probes retry, so it
   * must not count as playback demand.
   */
  private isPendingConfirmation(range: { start: number; end: number }): boolean {
    const pending = this.pendingSeek;
    if (!pending) return false;
    if (pending.start === range.start && pending.end === range.end) return false;

    return (
      range.start <= pending.end + PENDING_SEEK_MATCH_BYTES &&
      range.end >= pending.start - PENDING_SEEK_MATCH_BYTES
    );
  }

  private clampRange(start: number, end: number) {
    const totalLength = this.getTotalLength();
    if (!Number.isFinite(totalLength) || totalLength <= 0) return null;

    const clampedStart = clamp(Math.trunc(start), 0, totalLength);
    const clampedEnd = clamp(Math.trunc(end), 0, totalLength);
    if (clampedEnd <= clampedStart) return null;

    return { start: clampedStart, end: clampedEnd };
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
