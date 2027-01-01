import { mountIpcHandlers } from "@main/bridge/window";
import packManager from "@main/pack";
import { sendIfAlive } from "@main/util/send";
import { guiUrl, mainWindow, ManagedWindow } from "@main/window";
import { TogetherInviteContract, TogetherInviteParams } from "@shared/contracts/together-invite";
import { join } from "node:path";

export default class TogetherInviteWindow extends ManagedWindow {
  private type: string;
  private userdata: string;
  private actionSent = false;

  constructor(params: TogetherInviteParams) {
    super();
    const wnd = this.createBrowserWindow({
      title: params.desc,
      width: 420,
      height: 120,
      frame: false,
      resizable: false,
      maximizable: false,
      show: false,
      webPreferences: {
        partition: "open-orpheus",
        preload: join(import.meta.dirname, "together-invite.cjs"),
      },
    });
    this.type = params.type;
    this.userdata = params.userdata;
    const mount = mountIpcHandlers<TogetherInviteContract>(wnd.webContents, "invite", {
      getParams: async () => {
        // Also send skin name in one go.
        mount.emit.skinchange(packManager.skinPacks[1]);
        return params;
      },
      sendAction: async (_, action: string) => {
        this.sendAction(action);
      },
    });
    const unsub = packManager.on("skin2packloaded", ({ data }) => {
      if (!data.packName) return;
      mount.emit.skinchange(data.packName);
    });
    wnd.on("closed", () => {
      this.sendAction("close");
      unsub();
    });
    void wnd.loadURL(guiUrl("/ui-hint/together-invite"));
    void this.showNonDisturbing();
  }

  private sendAction(action: string) {
    if (this.actionSent) return;
    this.actionSent = true;
    // Sending any action should also close this notification
    this.destroy();
    sendIfAlive(mainWindow, "channel.call", "app.onSystemUIHint", {
      action,
      type: this.type,
      userdata: this.userdata,
    });
  }
}
