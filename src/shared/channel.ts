/** IPC channel names used by the legacy `window.channel` command surface. */
export const CHANNEL_CALL = "channel.call";
export const CHANNEL_CALL_STREAM = "channel.callStream";
export const CHANNEL_CALL_CALLBACK = "channel.callCallback";
export const CHANNEL_CALL_DONE = "channel.callDone";
export const CHANNEL_ENDATA = "channel.enData";
export const CHANNEL_DEDATA = "channel.deData";
export const CHANNEL_SERIAL_DATA = "channel.serialData";
export const CHANNEL_DESERIAL_DATA = "channel.deserialData";
export const CHANNEL_ENCODE_ANONYMOUS_ID = "channel.encodeAnonymousId";
export const CHANNEL_SERIAL_KEY = "channel.serialKey";

export interface ChannelCallbackError {
  name: string;
  message: string;
}

export type ChannelStreamResult = { kind: "stream" } | { kind: "result"; args: unknown[] };
