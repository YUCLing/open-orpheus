import { ipcMain } from "electron";

import { dispatcher } from "./calls";
import { sendIfAlive } from "./util/send";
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
import { toError } from "@shared/util/error";
import {
  deData,
  deserialData,
  encodeAnonymousId,
  enData,
  SERIAL_AES_KEY,
  serialData,
} from "./crypto";

import "./calls/index";

function serializeError(error: unknown): ChannelCallbackError {
  const normalized = toError(error);
  return { name: normalized.name, message: normalized.message };
}

function dispatchOneShot(
  command: string,
  event: Electron.IpcMainInvokeEvent,
  params: unknown[]
): Promise<unknown[] | false> {
  return new Promise((resolve, reject) => {
    void dispatcher
      .dispatch(
        command,
        (...args: unknown[]) => {
          resolve(args);
        },
        event,
        ...params
      )
      .then((result: unknown | false) => {
        if (result === false) {
          LOGGER.warn({ command }, "No handler registered for channel command");
          resolve(false); // No handler found for the command
        } else {
          LOGGER.trace({ command }, "Channel command handled");
        }
      })
      .catch(reject);
  });
}

ipcMain.handle(CHANNEL_CALL, (event, command: string, ...params: unknown[]) => {
  if (typeof command !== "string") {
    return Promise.reject(new TypeError("channel.call requires a command string"));
  }
  if (dispatcher.hasCallbackHandler(command)) {
    const message = "Callback command requires channel.callStream";
    LOGGER.error({ command }, message);
    return Promise.reject(new Error(`${message}: ${command}`));
  }
  return dispatchOneShot(command, event, params);
});

ipcMain.handle(
  CHANNEL_CALL_STREAM,
  (
    event,
    id: string,
    command: string,
    ...params: unknown[]
  ): ChannelStreamResult | false | Promise<ChannelStreamResult | false> => {
    if (typeof id !== "string" || typeof command !== "string") {
      return Promise.reject(new TypeError("channel.callStream requires an id and command"));
    }

    if (!dispatcher.hasCallbackHandler(command)) {
      return dispatchOneShot(command, event, params).then((result) =>
        result === false ? false : { kind: "result", args: result }
      );
    }

    let finished = false;
    let closed = false;
    const finish = (error?: unknown): void => {
      if (finished) return;
      finished = true;
      closed = true;
      if (error === undefined) {
        sendIfAlive(event.sender, CHANNEL_CALL_DONE, id);
      } else {
        sendIfAlive(event.sender, CHANNEL_CALL_DONE, id, serializeError(error));
      }
    };

    const callback = (...args: unknown[]): void => {
      if (closed) return;
      try {
        if (!sendIfAlive(event.sender, CHANNEL_CALL_CALLBACK, id, args)) {
          finish();
        }
      } catch (error) {
        LOGGER.error({ command, err: serializeError(error) }, "Failed to send channel callback");
        finish(error);
      }
    };

    void dispatcher.dispatch(command, callback, event, ...params).then(
      () => finish(),
      (error: unknown) => finish(error)
    );
    return { kind: "stream" };
  }
);

ipcMain.on(CHANNEL_ENDATA, (event, plaintext: string) => {
  const ciphertext = enData(plaintext);
  event.returnValue = ciphertext;
});

ipcMain.on(CHANNEL_DEDATA, (event, doubleBase64: string) => {
  const plaintextBuf = deData(doubleBase64);
  event.returnValue = plaintextBuf ? plaintextBuf.toString("utf8") : null;
});

ipcMain.on(CHANNEL_SERIAL_DATA, (event, apiPath: string, body: string | object) => {
  const hexParams = serialData(apiPath ?? "", body ?? "");
  event.returnValue = hexParams;
});

ipcMain.on(CHANNEL_DESERIAL_DATA, (event, hexParams: string | ArrayBuffer) => {
  const deserialized = deserialData(hexParams);
  event.returnValue = deserialized;
});

ipcMain.on(CHANNEL_ENCODE_ANONYMOUS_ID, (event, id: string) => {
  event.returnValue = Buffer.from(id + " " + encodeAnonymousId(id)).toString("base64");
});

ipcMain.on(CHANNEL_SERIAL_KEY, (event, key: string) => {
  const ciphertext = enData(key, SERIAL_AES_KEY, false);
  event.returnValue = ciphertext;
});
