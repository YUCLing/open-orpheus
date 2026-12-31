import { ipcRenderer } from "electron";
import { player } from "../audioplayer";
import { registerCallHandler } from "../calls";
import { fireNativeCall } from "../channel";
import { AudioPlayInfo } from "@shared/audio/types";
import { toError } from "@shared/util/error";

registerCallHandler<[string, AudioPlayInfo], void>("audioplayer.load", async (id, playInfo) => {
  LOGGER.debug(
    {
      playId: playInfo.playId,
      songId: playInfo.songId,
      type: playInfo.type,
      quality: playInfo.songQuality,
    },
    "Audio load requested"
  );
  ipcRenderer.send("player.playidupdate", playInfo.playId);
  await player.load(playInfo);
});

registerCallHandler<[AudioPlayInfo], void>(
  "audioplayer.setRefreshSongUrlResult",
  async (result) => {
    if (player.currentId !== result.playId) return;
    await player.load(result);
  }
);

registerCallHandler<[string], void>("audioplayer.play", async (id) => {
  if (player.currentId !== id) return;
  LOGGER.debug({ id }, "Audio playback requested");
  await player.play();
});

registerCallHandler<[string, string], void>("audioplayer.pause", (id) => {
  if (player.currentId !== id) return;
  LOGGER.debug({ id }, "Audio pause requested");
  player.pause();
});

registerCallHandler<[string], void>("audioplayer.stop", (id) => {
  if (player.currentId !== id) return;
  player.stop();
});

registerCallHandler<[string, string, number], void>("audioplayer.seek", (id, opId, time) => {
  if (player.currentId !== id) return;
  player.currentTime = time;
});

registerCallHandler<[string, string, number], void>("audioplayer.setVolume", (a, b, volume) => {
  player.volume = volume;
});

registerCallHandler<[number], void>("audioplayer.setPlaybackRate", (rate) => {
  player.playbackRate = rate;
});

// TODO: What's this?
registerCallHandler<object[], void>("audioplayer.setAudioStrategy", () => {
  console.warn("audioplayer.setAudioStrategy is not implemented yet.");
  LOGGER.warn("Call is not yet implemented");
});

// TODO: Implement this properly
registerCallHandler<
  [{ playId: string }],
  [
    {
      playedAudioTime: number;
      playedTime: number;
      result: boolean;
    },
  ]
>("audioplayer.getPlayedTime", () => {
  return [
    {
      playedAudioTime: player.currentTime,
      playedTime: player.currentTime,
      result: true,
    },
  ];
});

type AudioFormatSummary = {
  channels: number;
  samplerate: number;
  samplesize: number;
};

const failedPlaybackInfo = {
  cacheStrategyCode: "",
  cdnUsed: false,
  deviceAudioFormat: {
    channels: 0,
    samplerate: 0,
    samplesize: 0,
  },
  hasNetworkJanks: false,
  hasSeekJanks: false,
  hasSystemJanks: false,
  p2pUsed: false,
  playAudioFormat: {
    channels: 0,
    samplerate: 0,
    samplesize: 0,
  },
  playId: "",
  playedPercent: 0,
  playedTime: 0,
  preloadWholeCached: false,
  result: false,
  souceType: 0,
  sourceAudioFormat: {
    channels: 0,
    samplerate: 0,
    samplesize: 0,
  },
  strategyCode: "",
  wholeCached: true,
};

function formatSummary(
  channels: number,
  sampleRate: number,
  sampleSize: number
): AudioFormatSummary {
  return {
    channels: channels > 0 ? channels : 0,
    samplerate: sampleRate > 0 ? Math.round(sampleRate) : 0,
    samplesize: sampleSize > 0 ? sampleSize : 0,
  };
}

registerCallHandler<[{ playId: string }], [typeof failedPlaybackInfo]>(
  "audioplayer.getPlaybackInfo",
  (args) => {
    const currentId = player.currentId;
    const playId = args?.playId || currentId;
    const source = player.currentSourceFormat;
    const plan = player.currentRenderPlan;
    // A stopped player has no current play item; backend format/plan may still
    // retain the last song's values, but they no longer describe playback.
    if (!currentId || !source || !plan) {
      return [{ ...failedPlaybackInfo, playId }];
    }
    const context = player.audioContext;
    return [
      {
        ...failedPlaybackInfo,
        playId,
        result: true,
        sourceAudioFormat: formatSummary(
          source.channels,
          source.sampleRate,
          source.sampleSize ?? 0
        ),
        playAudioFormat: formatSummary(plan.output.channels, context.sampleRate, 32),
        deviceAudioFormat: formatSummary(context.destination.channelCount, context.sampleRate, 32),
        cacheStrategyCode: "memory",
        wholeCached: true,
        preloadWholeCached: true,
      },
    ];
  }
);

registerCallHandler<[number], void>("audioplayer.enableAudioData", async (enable) => {
  try {
    await player.setAudioDataEnabled(enable === 1);
  } catch (err) {
    LOGGER.error({ err: toError(err) }, `Failed to change audio data capture state`);
  }
});

let supportWatchEnabled = false;
registerCallHandler<[{ device: string; use_play_device: boolean }], [{ result: boolean }]>(
  "audioplayer.immerseSurroundSupport",
  () => {
    return [{ result: player.immersedSurroundSupported }];
  }
);

registerCallHandler<[{ device: string; use_play_device: boolean; enable: boolean }], void>(
  "audioplayer.immerseSurroundSupportWatch",
  (args) => {
    supportWatchEnabled = args?.enable !== false;
    LOGGER.debug({ enabled: supportWatchEnabled }, "Immersive surround support watch updated");
  }
);

player.onImmersiveSupportChange((supported) => {
  if (!supportWatchEnabled) return;
  LOGGER.debug({ supported }, "Immersive surround support changed");
  fireNativeCall("audioplayer.onImmerseSurroundSupportWatchChange", { result: supported });
});

// TODO: Audio player effect support
registerCallHandler<[string, [{ name: string; on: boolean }]], void>(
  "audioplayer.switchEffect",
  () => {
    return;
  }
);

type AudioDeviceInit = {
  deviceId: string;
  id: number;
  name: string;
};
type AudioDeviceInfo = AudioDeviceInit & {
  type: string;
};

registerCallHandler<[string, { device: AudioDeviceInit; type: string }], void>(
  "audioplayer.init",
  async (kind, { device }) => {
    if (kind === "device") {
      LOGGER.debug({ deviceId: device.deviceId }, "Audio output device requested");
      await Promise.allSettled([
        ipcRenderer.invoke("audio.setDevice", device.deviceId),
        player.setSinkId(device.deviceId),
      ]);
    }
  }
);

function mediaDeviceInfoToAudioDeviceInfo(device: MediaDeviceInfo): AudioDeviceInfo {
  return {
    deviceId: device.deviceId,
    id: -1,
    name: device.label,
    type: "WebAudio",
  };
}
registerCallHandler<[string], void>("audioplayer.enmeratorDevices", (deviceType) => {
  void navigator.mediaDevices.enumerateDevices().then((mediaDevices) => {
    let defaultDevice: AudioDeviceInfo | null = null;
    let currentDevice: AudioDeviceInfo | null = null;
    const devices = mediaDevices.flatMap((device) => {
      if (deviceType !== "getOutDevices" || device.kind !== "audiooutput") return [];
      const deviceInfo = mediaDeviceInfoToAudioDeviceInfo(device);
      if (device.deviceId === "default") defaultDevice = deviceInfo;
      if (device.deviceId === (player.audioContext as unknown as HTMLAudioElement).sinkId)
        currentDevice = deviceInfo;
      return [deviceInfo];
    });

    fireNativeCall(
      "audioplayer.onEnmeratorDevices",
      deviceType,
      [
        {
          type: "WebAudio",
          devices,
        },
      ],
      currentDevice ??
        defaultDevice ?? {
          deviceId: "default",
          id: -1,
          type: "WebAudio",
          name: "Default",
        }
    );
  });
});

const systemMasterVolume = {
  muted: false,
  realVolume: 1, // Actual system volume if not muted
  volume: 1,
};
registerCallHandler<[], [typeof systemMasterVolume]>("audioplayer.getSystemMasterVolume", () => {
  // TODO: Implement actual system master volume retrieval.
  return [systemMasterVolume];
});
