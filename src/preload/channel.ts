import { contextBridge, ipcRenderer } from "electron";
import { dispatcher } from "./calls";
import { createSessionId } from "./session";
import { toError } from "@shared/util/error";
import {
  CHANNEL_CALL,
  CHANNEL_CALL_CALLBACK,
  CHANNEL_CALL_DONE,
  CHANNEL_CALL_STREAM,
  CHANNEL_DEDATA,
  CHANNEL_DESERIAL_DATA,
  CHANNEL_ENDATA,
  CHANNEL_ENCODE_ANONYMOUS_ID,
  CHANNEL_SERIAL_DATA,
  CHANNEL_SERIAL_KEY,
  type ChannelCallbackError,
  type ChannelStreamResult,
} from "@shared/channel";

const CALL_DEBUG = false; // Set to true to enable debug logs for channel.call
let _callDebugId = 0;

const nativeCallbacks: Record<string, (...args: unknown[]) => void> = Object.create(null);
const streamCallbacks = new Map<string, (...args: unknown[]) => void>();
const streamSession = createSessionId();
let nextStreamId = 0;

ipcRenderer.on(CHANNEL_CALL, (_event, command: string, ...args: unknown[]) => {
  fireNativeCall(command, ...args);
});

ipcRenderer.on(CHANNEL_CALL_CALLBACK, (_event, id: string, args: unknown[]) => {
  const callback = streamCallbacks.get(id);
  if (!callback) return;
  try {
    callback(...args);
  } catch (error) {
    LOGGER.warn({ id, err: toError(error) }, "Renderer channel callback threw");
  }
});

ipcRenderer.on(CHANNEL_CALL_DONE, (_event, id: string, error?: ChannelCallbackError) => {
  if (!streamCallbacks.delete(id)) return;
  if (error) {
    LOGGER.warn({ id, err: error }, "Channel callback stream finished with an error");
  }
});

export function fireNativeCall<Args extends unknown[]>(command: string, ...args: Args) {
  if (
    CALL_DEBUG &&
    command !== "audioplayer.onPlayProgress" &&
    command !== "audioplayer.onAudioData"
  ) {
    // Avoid logging the very frequent calls to reduce noise
    console.debug(`Received nativeCall: ${command} with args:`, args);
  }
  const callback = nativeCallbacks[command];
  callback?.(...args);
}

contextBridge.exposeInMainWorld("channel", {
  enData: (data: string) => ipcRenderer.sendSync(CHANNEL_ENDATA, data),
  deData: (data: string) => ipcRenderer.sendSync(CHANNEL_DEDATA, data),
  serialData: (data: [string, string | object]) =>
    ipcRenderer.sendSync(CHANNEL_SERIAL_DATA, ...data),
  deSerialData: (hexParams: string) => ipcRenderer.sendSync(CHANNEL_DESERIAL_DATA, hexParams),
  encodeAnonymousId: (data: string) => ipcRenderer.sendSync(CHANNEL_ENCODE_ANONYMOUS_ID, data),
  serialKey: (key: string) => ipcRenderer.sendSync(CHANNEL_SERIAL_KEY, key),
  call: async (command: string, callback: (...args: unknown[]) => void, params: unknown[]) => {
    if (CALL_DEBUG) {
      const id = _callDebugId++;
      console.debug("channel.call:", id, `${command} with params:`, ...params);
      const originalCallback = callback;
      callback = (...args) => {
        console.debug("R:channel.call:", id, `for ${command} with args:`, ...args);
        originalCallback(...args);
      };
    }
    const ret = await dispatcher.dispatch(command, callback, ...params);
    if (ret === false) {
      // No local handler: open a callback stream with the main process.
      const id = `${streamSession}:${++nextStreamId}`;
      streamCallbacks.set(id, callback);
      let result: ChannelStreamResult | false;
      try {
        result = (await ipcRenderer.invoke(CHANNEL_CALL_STREAM, id, command, ...params)) as
          | ChannelStreamResult
          | false;
      } catch (error) {
        streamCallbacks.delete(id);
        LOGGER.warn({ command, err: toError(error) }, "Channel callback stream request failed");
        throw error;
      }
      if (result === false) {
        streamCallbacks.delete(id);
        LOGGER.warn({ command, params }, `Unimplemented call command`);
        console.warn(`Unimplemented call command:`, command, `, params`, params);
        return;
      }
      if (result.kind === "stream") {
        return;
      }
      streamCallbacks.delete(id);
      callback.call(undefined, ...result.args);
    }
  },
  registerCall: (cmdEvent: string, callback: (...args: unknown[]) => void) => {
    nativeCallbacks[cmdEvent] = callback;
  },
  viewCall: () => {
    // TODO: Confirm if we need to hardcode this just like this or we track?
    return [];
  },
});
