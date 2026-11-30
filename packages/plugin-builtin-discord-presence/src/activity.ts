import { ActivityType, RPCSetActivityArgs, StatusDisplayType } from "discord-api-types/v10";
import type {
  PlaybackSnapshot,
  PlaybackStatus,
} from "@open-orpheus/plugin-api/host/src/main/playback/types.js";

export type DiscordActivity = RPCSetActivityArgs["activity"];

export interface ActivityInput {
  /** Playback state, taken straight from `PlaybackController.snapshot`. */
  playback: PlaybackSnapshot;
  /** Whether the position belongs to this track: a new track has no usable position yet. */
  positionKnown: boolean;
  /** Current Unix seconds, supplied by the caller so tests can pin the clock. */
  now: number;
  /** Shrinks artwork to the profile-card size; implementors fall back to the raw URL. */
  imageSize: (url: string, size: number) => string;
}

export const PLAYBACK_STATUS_PLAYING: PlaybackStatus = "playing";
const PLAYBACK_STATUS_STOPPED: PlaybackStatus = "stopped";

const MAX_TEXT_LENGTH = 128;
const MIN_TEXT_LENGTH = 2;
/** Artwork size shown on the profile card; source images are usually far larger. */
const COVER_SIZE = 256;
const NUMERIC_TRACK_ID = /^[0-9]+$/;
const APP_ICON =
  "https://raw.githubusercontent.com/YUCLing/open-orpheus/3a4f5f0ebffac66d7409117409822eb6d8839e50/assets/icon_256.png";

/** Normalizes whitespace and truncates to Discord's text length limit. */
function presenceText(value: string): string {
  const text = value.trim().toWellFormed();
  if (text.length <= MAX_TEXT_LENGTH) return text;

  const cut = text.slice(0, MAX_TEXT_LENGTH);
  // The cut can land inside a surrogate pair, so drop the lone half.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Builds the Rich Presence activity from playback state; reads nothing beyond it and the clock.
 *
 * A paused track keeps its details but drops `timestamps`: Discord has no paused state,
 * so any timestamp keeps rendering as a progress bar or a running timer.
 */
export function buildActivity({
  playback,
  positionKnown,
  now,
  imageSize,
}: ActivityInput): DiscordActivity | null {
  const { track, cover, status, advancing, position, duration, rate } = playback;
  // Stopped clears the activity; paused keeps the track without progress.
  if (!track || status === PLAYBACK_STATUS_STOPPED) return null;
  const playing = status === PLAYBACK_STATUS_PLAYING;
  const title = presenceText(track.title);
  // Discord rejects text shorter than 2 characters, so such a track cannot be published.
  if (title.length < MIN_TEXT_LENGTH) return null;

  const artist = presenceText(track.artist);
  // Only http(s) artwork can go to Discord; local files fall back to the app icon.
  const hasCover = cover?.startsWith("http:") || cover?.startsWith("https:");
  const activity: DiscordActivity = {
    type: ActivityType.Listening,
    status_display_type: StatusDisplayType.Details,
    details: title,
    assets: {
      large_image: hasCover ? imageSize(cover!, COVER_SIZE) : APP_ICON,
      large_text: hasCover ? title : "Open Orpheus",
    },
  };
  if (NUMERIC_TRACK_ID.test(track.id)) {
    activity.details_url = `https://music.163.com/song?id=${track.id}`;
  }
  if (artist.length >= MIN_TEXT_LENGTH) activity.state = artist;
  // Discord infers the time display from timestamps alone: omit them while paused,
  // otherwise the bar keeps moving.
  if (
    playing &&
    advancing &&
    positionKnown &&
    position !== null &&
    Number.isFinite(position) &&
    position >= 0 &&
    duration !== null &&
    Number.isFinite(duration) &&
    duration > position &&
    Number.isFinite(rate) &&
    rate > 0
  ) {
    // Local RPC uses Unix seconds; derive the remaining time from the real rate.
    const start = Math.floor(now - position / rate);
    const end = Math.ceil(now + (duration - position) / rate);
    if (start > 0 && Number.isSafeInteger(end)) activity.timestamps = { start, end };
  }
  return activity;
}
