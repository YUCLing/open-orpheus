import { ipcRenderer } from "electron";
import Emittery from "emittery";
import Chatroom, { V2NIMChatroomConst } from "nim-web-sdk-ng/dist/v2/CHATROOM_BROWSER_SDK";
import type { V2NIMChatroomClient } from "nim-web-sdk-ng/dist/v2/CHATROOM_BROWSER_SDK";
import type { V2NIMChatroomMessage } from "nim-web-sdk-ng/dist/v2/CHATROOM_BROWSER_SDK/V2NIMChatroomMessageService";
import type { DebugLevel } from "nim-web-sdk-ng/dist/v2/CHATROOM_BROWSER_SDK/V2NIMChatroomService";

import type { NetworkFetchRequest, NetworkFetchResponse } from "@main/network/types";
import { CHANNEL_CALL } from "@shared/channel";

export type YunxinIMEvents = {
  chatroommsg: string | undefined;
};

export default class YunxinIM extends Emittery<YunxinIMEvents> {
  static APP_KEY = "3a6a3e48f6854dfa4e4464f3bdaec3b4";

  private chatroom: V2NIMChatroomClient | null = null;
  private roomId: string | null = null;

  get room() {
    return this.roomId;
  }

  async connect() {
    const res: NetworkFetchResponse = (
      await ipcRenderer.invoke(CHANNEL_CALL, "network.fetch", {
        url: "https://music.163.com/api/middle/im/token/get",
        method: "POST",
        headers: {},
        body: "",
        retryCount: 3,
      } satisfies NetworkFetchRequest)
    )[0];
    if (res.code !== 0 || !res.blob) throw new Error("Cannot fetch IM token");
  }

  async joinRoom(roomId: string) {
    if (this.chatroom) throw new Error("Chatroom is already joined");

    const chatroom = Chatroom.newInstance({
      appkey: YunxinIM.APP_KEY,
      debugLevel: "warn" as DebugLevel,
    });
    this.chatroom = chatroom;
    this.roomId = roomId;

    try {
      chatroom.on("onChatroomStatus", (status, error) => {
        LOGGER.info({ status, error, roomId }, "Chatroom status changed");
      });
      chatroom.on("onChatroomKicked", (kickedInfo) => {
        LOGGER.warn({ kickedInfo, roomId }, "Kicked from chatroom");
      });
      chatroom.V2NIMChatroomService.on("onReceiveMessages", (messages: V2NIMChatroomMessage[]) => {
        for (const message of messages) {
          void this.emit(
            "chatroommsg",
            message.messageType === V2NIMChatroomConst.V2NIMMessageType.V2NIM_MESSAGE_TYPE_CUSTOM
              ? message.attachment?.raw
              : message.text
          );
        }
      });

      await chatroom.enter(roomId, {
        anonymousMode: true,
        roomNick: "listen_together_user",
        enableLbs: true,
      });
    } catch (error) {
      if (this.chatroom === chatroom) {
        this.chatroom = null;
        this.roomId = null;
      }
      try {
        const cleanup: unknown = Chatroom.destroyInstance(chatroom.getInstanceId());
        await Promise.resolve(cleanup);
      } catch (cleanupError) {
        LOGGER.warn({ roomId, err: cleanupError }, "Failed to destroy chatroom after join failure");
      }
      throw error;
    }

    LOGGER.info({ roomId }, "Chatroom joined");
  }

  private disconnectPromise: Promise<unknown> | null = null;
  async disconnect() {
    if (!this.chatroom) return;
    if (this.disconnectPromise) return await this.disconnectPromise;

    return await (this.disconnectPromise = Promise.resolve()
      .then(() => {
        if (!this.chatroom) return;
        const chatroom = this.chatroom;
        this.chatroom = null;
        this.roomId = null;
        return Chatroom.destroyInstance(chatroom.getInstanceId());
      })
      .finally(() => (this.disconnectPromise = null)));
  }

  async leaveRoom() {
    await this.disconnect();
  }
}
