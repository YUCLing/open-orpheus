import { mountIpcHandlers } from "@main/bridge/window";
import AppMenu from "@main/menu";
import { sendIfAlive } from "@main/util/send";
import { guiUrl, mainWindow, ManagedWindow } from "@main/window";
import { PushNotifyContract, PushNotifyParams } from "@shared/contracts/push-notify";
import { AppMenuItem } from "@shared/types/menu";
import { join } from "node:path";

export default class PushNotifyWindow extends ManagedWindow {
  private type: string;
  private menuItems: AppMenuItem[];
  private userdata: string;
  private actionSent = false;

  constructor(params: PushNotifyParams) {
    super();
    const wnd = this.createBrowserWindow({
      title: params.title,
      width: 280,
      height: 400,
      frame: false,
      resizable: false,
      maximizable: false,
      show: false,
      webPreferences: {
        partition: "open-orpheus",
        preload: join(import.meta.dirname, "push-notify.cjs"),
      },
    });
    this.type = params.type;
    this.menuItems = JSON.parse(params.menu) as AppMenuItem[];
    this.userdata = params.userdata;
    mountIpcHandlers<PushNotifyContract>(wnd.webContents, "notify", {
      getParams: async () => params,
      showMenu: async () => {
        const menu = new AppMenu(this.menuItems);
        this.setMenu(menu);
        menu.setClickHandler((menuId) => {
          if (!menuId) return;
          this.sendAction(menuId);
        });
        await menu.show(wnd);
      },
      sendAction: async (_, action: string) => {
        this.sendAction(action);
      },
      close: async () => {
        this.destroy();
      },
    });
    wnd.on("closed", () => {
      this.sendAction("close");
    });
    void wnd.loadURL(guiUrl("/ui-hint/push-notify"));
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
