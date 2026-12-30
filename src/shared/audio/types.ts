import type { ChannelInterpretation, ChannelLayoutId } from "./layouts";

/** Parse info supplied by the host/network layer. */
export type AudioPlayInfo = {
  playId: string;
  aiprocessorRatio: number;
  destLevel: string;
  songId: string;
  songQuality: "standard" | "exhigh" | "hires" | "jyeffect" | "vivid" | "sky" | "jymaster" | string;
} & (
  | {
      type: 0;
      bitrate: "exhigh" | "hires" | string;
      path: string;
      playbrt: number;
    }
  | {
      type: 4;
      songId: string;
      audioFormat: "m4a" | "flac" | "av3a" | string;
      audioType: "track" | string;
      bitrate: number;
      br: string;
      expireTime: number;
      extHeader: string;
      fileSize: number;
      format: unknown;
      freeTrialInfo: unknown | null;
      freeTrialPrivilege: {
        resConsumable: boolean;
        userConsumable: boolean;
        listenType: unknown | null;
        playReason: unknown | null;
        cannotListenReason: unknown | null;
        freeLimitTagType: unknown | null;
      };
      level: string;
      md5: string;
      playInfoStr: string;
      podcastCtrp: unknown | null;
      rightSource: number;
      songDuration: string;
      musicurl: string;
    }
);

/** Format of audio arriving from a playback backend. */
export interface AudioFormatInfo {
  sampleRate: number;
  channels: number;
  layout: ChannelLayoutId;
  sampleSize?: 16 | 24 | 32 | 0;
}

/** What the current output device can render. */
export interface OutputCapability {
  maxChannels: number;
  sampleRate: number;
}

export interface RenderPlanOutput {
  layout: ChannelLayoutId;
  channels: number;
  interpretation: ChannelInterpretation;
}

/** The single decision object that drives the audio render graph. */
export interface RenderPlan {
  source: AudioFormatInfo;
  output: RenderPlanOutput;
  /**
   * "identity" or pure reorder: no gain changes, no limiter.
   * "downmix": channels folded/gained; per-channel lookahead limiters apply.
   * "legacy-stereo": client-compatible stereo matrix + stereo limiters.
   */
  conversion: "identity" | "downmix" | "legacy-stereo";
  /**
   * Row-major source→output gain matrix, `matrix[out][src]`. Always present,
   * even for identity/reorder, so the pipeline can treat every plan uniformly.
   */
  matrix: number[][];
  workletChannels: number;
  effects: "normal" | "bypass";
}
