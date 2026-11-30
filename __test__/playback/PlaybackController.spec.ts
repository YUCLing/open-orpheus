import { beforeEach, describe, expect, it } from "vitest";

import PlaybackController from "../../src/main/playback/PlaybackController";
import { PlaybackChange, PlaybackStatus } from "../../src/main/playback/types";

const track = { id: "1", title: "title", artist: "artist", album: "album" };

/** Emittery delivers events in microtasks; drain the queue before asserting. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PlaybackController advancing state", () => {
  let player: PlaybackController;
  let advancing: boolean[];

  beforeEach(() => {
    player = new PlaybackController();
    advancing = [];
    player.on("advancingchange", ({ data }) => {
      advancing.push(data);
    });
    player.setTrack(track);
  });

  it("reports playback transitions, collapsed to actual changes", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPlaybackChange(PlaybackChange.Playing); // unchanged
    player.applyPlaybackChange(PlaybackChange.Stalled);
    player.applyPlaybackChange(PlaybackChange.Seeking); // unchanged
    player.applyPlaybackChange(PlaybackChange.Paused); // unchanged
    await flush();

    expect(advancing).toEqual([true, false]);
    expect(player.snapshot.advancing).toBe(false);
  });

  it("resumes advancing when a seek completes while playing", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPlaybackChange(PlaybackChange.Seeking);
    player.applyPosition(60, true);
    await flush();

    // `seeking` freezes the clock and a playing seek never emits `playing` again.
    expect(advancing).toEqual([true, false, true]);
    expect(player.snapshot.advancing).toBe(true);
  });

  it("stays frozen when a seek completes while paused", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPlaybackChange(PlaybackChange.Paused);
    player.applyPosition(60, true);
    await flush();

    expect(advancing).toEqual([true, false]);
    expect(player.snapshot.status).toBe(PlaybackStatus.Paused);
    expect(player.snapshot.advancing).toBe(false);
  });

  it("repairs a lone stall once progress resumes", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Stalled);
    await flush();
    expect(advancing).toEqual([true, false]);

    // Only a progress update: the renderer may never send `playing` again.
    player.applyPosition(30);
    await flush();

    expect(advancing).toEqual([true, false, true]);
    expect(player.snapshot.advancing).toBe(true);
  });

  it("ignores a frozen position re-reported while stalled", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Stalled);
    await flush();
    expect(advancing).toEqual([true, false]);

    // The AV3A clock keeps ticking every 250ms with an unchanged position.
    player.applyPosition(20);
    player.applyPosition(20);
    await flush();

    expect(advancing).toEqual([true, false]);
    expect(player.snapshot.advancing).toBe(false);

    player.applyPosition(20.25);
    await flush();

    expect(advancing).toEqual([true, false, true]);
    expect(player.snapshot.advancing).toBe(true);
  });

  it("does not resume from a progress update while paused", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Paused);
    player.applyPosition(30);
    await flush();

    expect(advancing).toEqual([true, false]);
    expect(player.snapshot.advancing).toBe(false);
  });

  it("ignores ordinary progress updates", async () => {
    player.applyPlaybackChange(PlaybackChange.Playing);
    player.applyPosition(10);
    await flush();

    expect(advancing).toEqual([true]);
    expect(player.snapshot.advancing).toBe(true);
  });
});
