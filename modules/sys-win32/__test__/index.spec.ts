import { expect, test } from "vitest";

import { MediaSession, canShutdown } from "../index";

test("creates an SMTC session and accepts metadata", () => {
  const session = new MediaSession();
  expect(() =>
    session.setMetadata({ title: "Title", artist: "Artist", album: "Album", artUrl: "" })
  ).not.toThrow();
  expect(() => session.setPlaybackStatus("playing")).not.toThrow();
  expect(() => session.setPlaybackStatus("paused")).not.toThrow();
  expect(() => session.setPlaybackStatus("stopped")).not.toThrow();
  expect(() => session.setTimelineProperties(0, 1_800_000_000)).not.toThrow();
  expect(() => session.setEventHandler(null)).not.toThrow();
});

test("reports shutdown capability without performing a shutdown", () => {
  expect(typeof canShutdown()).toBe("boolean");
});

test("rejects an unknown playback status", () => {
  const session = new MediaSession();
  expect(() => session.setPlaybackStatus("unsupported")).toThrow(/Unknown playback status/);
});
