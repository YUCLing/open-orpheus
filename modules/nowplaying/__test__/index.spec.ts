import { expect, test } from "vitest";

import { MediaSession } from "../index";

test("creates a session and accepts metadata", () => {
  const session = new MediaSession();
  expect(() =>
    session.setMetadata({
      title: "Title",
      artist: "Artist",
      album: "Album",
      duration: 180_000,
      elapsed: 1_000,
      rate: 1,
      artUrl: "",
    })
  ).not.toThrow();
  expect(() => session.setPlaybackState("playing")).not.toThrow();
  expect(() => session.setPlaybackState("paused")).not.toThrow();
  expect(() => session.setMetadata(null)).not.toThrow();
  expect(() => session.setEventHandler(null)).not.toThrow();
});

test("rejects an unknown playback state", () => {
  const session = new MediaSession();
  expect(() => session.setPlaybackState("unsupported")).toThrow(/Unknown playback state/);
});
