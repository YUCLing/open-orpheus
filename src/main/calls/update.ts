import { BrowserWindow, Notification } from "electron";

import { registerCallHandler } from "../calls";
import { sendIfAlive } from "../util/send";
import { CHANNEL_CALL } from "@shared/channel";

registerCallHandler<
  [
    {
      filename: string;
      hash: string;
      installVer: string;
      installtype: string;
      params: string;
      patchMd5: string;
      patchRawVer: string;
      patchUrl: string;
      patchUrlHeader: string;
      url: string;
      urlHeader: string;
      xmlDownloadUrl: string;
    },
  ],
  void
>("update.startUpdate", (event) => {
  LOGGER.warn("In-app update is not supported");
  // Let update window show first before the dialog (if update is triggered manually)
  setTimeout(async () => {
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (!wnd) {
      LOGGER.error("Failed to show update dialog: main window is unavailable");
      throw new Error("Main window's dead?");
    }
    new Notification({
      title: "Open Orpheus",
      body: "由于更新包和 Open Orpheus 的特殊性，Open Orpheus 无法支持在网易云内更新，十分抱歉。",
    }).show();
    sendIfAlive(
      event.sender,
      CHANNEL_CALL,
      "update.onupdateprogress",
      "", // currentFile
      0, // downloadPercent
      0, // totalPercent
      true, // isEnd
      1, // code
      "" // ext?
    );
  }, 500);
});
