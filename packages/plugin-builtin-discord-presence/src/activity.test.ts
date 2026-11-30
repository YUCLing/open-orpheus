import { describe, expect, it } from "vitest";

import { buildActivity, PLAYBACK_STATUS_PLAYING } from "./activity";

const now = 1_760_000_000;
const track = { id: "1234567", title: "Song", artist: "Artist", album: "Album" };
const appIcon =
  "https://raw.githubusercontent.com/YUCLing/open-orpheus/3a4f5f0ebffac66d7409117409822eb6d8839e50/assets/icon_256.png";

type Input = Parameters<typeof buildActivity>[0];
type PlaybackInput = Input["playback"];

interface Overrides extends Partial<Omit<Input, "playback">> {
  playback?: Partial<PlaybackInput>;
}

function input({ playback, ...rest }: Overrides = {}): Input {
  return {
    playback: {
      track,
      cover: "https://example.com/cover.jpg",
      status: PLAYBACK_STATUS_PLAYING,
      advancing: true,
      position: 20,
      duration: 180,
      rate: 1,
      volume: 1,
      playbackMode: null,
      ...playback,
    },
    positionKnown: true,
    now,
    imageSize: (url, size) => `${url}?param=${size}y${size}`,
    ...rest,
  };
}

describe("buildActivity", () => {
  it("builds an activity for a displayable track, null when stopped or untitled", () => {
    expect(buildActivity(input())).not.toBeNull();
    expect(buildActivity(input({ playback: { track: null } }))).toBeNull();
    expect(buildActivity(input({ playback: { status: "stopped" } }))).toBeNull();
    expect(buildActivity(input({ playback: { track: { ...track, title: "   " } } }))).toBeNull();
    // Discord requires at least 2 characters, so shorter titles cannot be published.
    expect(buildActivity(input({ playback: { track: { ...track, title: "A" } } }))).toBeNull();
  });

  it("publishes path-like titles and artists verbatim", () => {
    const activity = buildActivity(
      input({
        playback: {
          track: { ...track, title: "/home/user/song.flac", artist: "file:///home/user/artist" },
        },
      })
    );
    expect(activity?.details).toBe("/home/user/song.flac");
    expect(activity?.state).toBe("file:///home/user/artist");
  });

  it("keeps the track but drops timestamps while paused", () => {
    // advancing stays true here; the paused status alone must suppress timestamps.
    const paused = buildActivity(input({ playback: { status: "paused" } }));
    expect(paused).toEqual({
      type: 2,
      status_display_type: 2,
      details: "Song",
      details_url: "https://music.163.com/song?id=1234567",
      assets: {
        large_image: "https://example.com/cover.jpg?param=256y256",
        large_text: "Song",
      },
      state: "Artist",
    });
    expect(paused).not.toHaveProperty("timestamps");
  });

  it("uses the http artwork as the large image and puts the artist in state", () => {
    expect(buildActivity(input())).toEqual({
      type: 2,
      status_display_type: 2,
      details: "Song",
      details_url: "https://music.163.com/song?id=1234567",
      assets: {
        large_image: "https://example.com/cover.jpg?param=256y256",
        large_text: "Song",
      },
      state: "Artist",
      timestamps: { start: now - 20, end: now + 160 },
    });
  });

  it("adds the song link only when the id is fully numeric", () => {
    const withId = (id: string) => buildActivity(input({ playback: { track: { ...track, id } } }));

    expect(withId("42")?.details_url).toBe("https://music.163.com/song?id=42");
    for (const id of [
      "/home/user/song.flac",
      "file:///home/user/song.flac",
      "12a",
      "",
      " 12",
      "１２３",
    ]) {
      expect(withId(id)).not.toHaveProperty("details_url");
    }
  });

  it("resizes only http artwork", () => {
    const calls: Array<[string, number]> = [];
    const imageSize = (url: string, size: number) => {
      calls.push([url, size]);
      return `${url}#${size}`;
    };

    const file = "file:///tmp/cover.png";
    expect(
      buildActivity(input({ imageSize, playback: { cover: file } }))?.assets?.large_image
    ).toBe(appIcon);
    expect(calls).toEqual([]);

    expect(
      buildActivity(input({ imageSize, playback: { cover: "https://cdn/cover.jpg" } }))?.assets
        ?.large_image
    ).toBe("https://cdn/cover.jpg#256");
    expect(calls).toEqual([["https://cdn/cover.jpg", 256]]);
  });

  it("falls back to the app icon for local or missing artwork", () => {
    for (const cover of ["file:///tmp/cover.png", null]) {
      const activity = buildActivity(input({ playback: { cover } }));
      expect(activity?.assets).toEqual({ large_image: appIcon, large_text: "Open Orpheus" });
    }
  });

  it("omits state when the artist is missing or too short", () => {
    expect(
      buildActivity(input({ playback: { track: { ...track, artist: "A" } } }))
    ).not.toHaveProperty("state");
    expect(
      buildActivity(input({ playback: { track: { ...track, artist: "" } } }))
    ).not.toHaveProperty("state");
    expect(
      buildActivity(input({ playback: { track: { ...track, artist: "   " } } }))
    ).not.toHaveProperty("state");
  });

  it("truncates titles by UTF-16 code units without splitting surrogate pairs", () => {
    const details = (title: string) =>
      buildActivity(input({ playback: { track: { ...track, title } } }))?.details;

    // 128 CJK characters sit exactly on the limit; 129 truncate to 128.
    expect(details("测".repeat(128))).toBe("测".repeat(128));
    expect(details("测".repeat(130))).toBe("测".repeat(128));
    // Each emoji takes 2 code units, so 64 fill the limit; truncation must not split one.
    expect(details("🎵".repeat(70))).toBe("🎵".repeat(64));
    expect(details(`${"a".repeat(127)}🎵`)).toBe("a".repeat(127));
  });

  it("computes start and end from the playback rate and the supplied clock", () => {
    expect(buildActivity(input({ playback: { rate: 2 } }))?.timestamps).toEqual({
      start: now - 10,
      end: now + 80,
    });
    expect(buildActivity(input({ playback: { rate: 0.5 } }))?.timestamps).toEqual({
      start: now - 40,
      end: now + 320,
    });
  });

  it("omits timestamps when progress is unreliable", () => {
    const cases: Overrides[] = [
      { playback: { advancing: false } },
      { positionKnown: false },
      { playback: { position: null } },
      { playback: { duration: null } },
      { playback: { duration: 20 } },
      { playback: { rate: 0 } },
    ];
    for (const overrides of cases) {
      expect(buildActivity(input(overrides))).not.toHaveProperty("timestamps");
    }
  });
});
