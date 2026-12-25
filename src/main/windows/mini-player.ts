import { join } from "node:path";

import { BrowserWindow } from "electron";
import type { BrowserWindowConstructorOptions } from "electron";
import photon from "@silvia-odwyer/photon-node";
import psd from "@webtoon/psd";
import { DOMParser, Element } from "@xmldom/xmldom";
import { dragWindow } from "../window/bindings";

import { guiUrl, mainWindow, ManagedWindow, OnDemandWindow, switchWindowPolicy } from "../window";
import { sendIfAlive } from "../util/send";
import type { Mount } from "@shared/bridge/hub";
import { mountIpcHandlers } from "../bridge/window";
import { SETTINGS } from "@shared/settings";
import { toError } from "@shared/util/error";
import { MiniPlayerContract } from "@shared/contracts/mini-player-api";
import type { BtnImages, BtnState } from "@shared/types/dui";
import { registerInputRegionHandlers } from "../bridge/modules/inputRegion";
import packManager from "../pack";
import type SkinPack from "../packs/SkinPack";
import { extractColor } from "../skin/color";
import { argbToCss, parseBtnState } from "../skin/dui";
import type {
  MiniPlayerLikeMark,
  MiniPlayerPlayInfo,
  MiniPlayerPlayState,
  MiniPlayerListElement,
  MiniPlayerFullState,
  MiniPlayerStyle,
  MiniPlayerTogetherStatus,
} from "@shared/types/mini-player";
import { registerLyricsHandlers } from "../bridge/modules/lyrics";
import { font } from "../gui";
import { events as settingsEvents, kv as settings } from "../settings";
import { CHANNEL_CALL } from "@shared/channel";

// State
let playInfo: MiniPlayerPlayInfo | null = null;
let coverUrl: string | null = null;
let likeMark: MiniPlayerLikeMark = 0;
let favour = false;
let mute = false;
let currentPlay: string | null = null;
let playState: MiniPlayerPlayState = { playing: false };
let listItems: MiniPlayerListElement[] = [];
let togetherStatus: MiniPlayerTogetherStatus = {
  status: "alone",
  self: { avatarUrl: "" },
  other: { avatarUrl: "" },
};

function btn(icon: string, color = "#333333", ext = "svg"): BtnImages {
  return {
    normal: { uri: `gui://skin/btn/${icon}.${ext}`, color },
    hot: { uri: `gui://skin/btn/${icon}.${ext}`, color },
    pushed: { uri: `gui://skin/btn/${icon}.${ext}`, color },
  };
}

const defaultStyle: MiniPlayerStyle = {
  background: "#ffffff",

  lrcColor: "#1a1a1a",

  titleColor: "#1a1a1a",
  artistColor: "#666666",

  prevButton: btn("previous"),
  playButton: {
    normal: { uri: `gui://skin/btn/toplay.svg`, color: "#333333" },
    hot: { uri: `gui://skin/btn/toplay_over.svg`, color: "#333333" },
    pushed: { uri: `gui://skin/btn/toplay_over.svg`, color: "#333333" },
  },
  pauseButton: {
    normal: { uri: `gui://skin/btn/topause.svg`, color: "#333333" },
    hot: { uri: `gui://skin/btn/topause_over.svg`, color: "#333333" },
    pushed: { uri: `gui://skin/btn/topause_over.svg`, color: "#333333" },
  },
  nextButton: btn("next"),

  loveButton: btn("love"),
  lovedButton: btn("loved"),

  favourButton: btn("praise"),
  favouredButton: btn("praise"),

  volumeButton: btn("voice"),
  volumeMutedButton: btn("voice_muted"),

  listButton: btn("showlist"),

  closeButton: btn("close"),
  toWebButton: btn("toweb"),

  list: {
    background: "rgba(255,255,255,0.93)",
    itemBackground: "rgba(0,0,0,0.03)",
    hoverBackground: "rgba(0,0,0,0.05)",
    selectedBackground: "rgba(0,0,0,0.08)",
    playingBackground: "rgba(59,130,246,0.12)",
    scrollBar: "rgba(0,0,0,0.1)",
    playButton: btn("listplaying"),
    pauseButton: btn("listpause"),
    radioIcon: btn("radio_nl", undefined, "png"),
    radioHoverIcon: btn("radio_hl", undefined, "png"),
    color: "#000000",
    hoverColor: "#333333",
    selectedColor: "#333333",
  },
};

let style: MiniPlayerStyle = defaultStyle;

packManager.on("skin2packloaded", async (event) => {
  const skinPack = event.data.pack as SkinPack;
  const [
    bg,
    listBg,
    listItemBg,
    listHoverBg,
    listSelectedBg,
    listPlayingBg,
    listScrollBarBg,
    skinBuf,
    listElBuf,
  ] = await Promise.all(
    [
      "/mini/main/panel.png",
      "/mini/list/bk.png",
      "/mini/list/itmbk.png",
      "/mini/list/hover.png",
      "/mini/list/selected.png",
      "/mini/list/playing.png",
      "/mini/list/scrlbar.png",
      "/mini/skin.xml",
      "/mini/list/element.xml",
    ].map((p) => skinPack.readFile(p))
  );
  const [
    bgColor,
    listBgColor,
    listItemBgColor,
    listHoverBgColor,
    listSelectedBgColor,
    listPlayingBgColor,
    listScrollBarBgColor,
  ] = await Promise.all(
    [bg, listBg, listItemBg, listHoverBg, listSelectedBg, listPlayingBg, listScrollBarBg].map(
      async (buf) => {
        let img: photon.PhotonImage;
        if (buf.subarray(0, 4).toString("ascii") === "8BPS") {
          // It's a PSD, convert it (Netease is so freaking stupid)
          const p = psd.parse(buf.buffer as ArrayBuffer);
          const data = await p.composite();
          img = new photon.PhotonImage(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            p.width,
            p.height
          );
        } else {
          img = photon.PhotonImage.new_from_byteslice(buf);
        }
        return extractColor(img);
      }
    )
  );

  const style: Partial<MiniPlayerStyle> = {};

  style.background = bgColor;

  const parser = new DOMParser();

  const parseWrapper = (attr: string): BtnState | null => {
    const state = parseBtnState(attr);
    if (!state) return null;
    state.uri = `gui://skin2/${state.uri}`;
    return state;
  };

  const extractBtnImagesFromElement = (el: Element): BtnImages | null => {
    const normal = el.getAttribute("normalimage");
    const hot = el.getAttribute("hotimage");
    const pushed = el.getAttribute("pushedimage");
    if (!normal) return null;
    const images: BtnImages = {
      normal: parseWrapper(normal)!,
    };
    if (hot) images.hot = parseWrapper(hot)!;
    if (pushed) images.pushed = parseWrapper(pushed)!;
    return images;
  };

  const skinXml = skinBuf.toString("utf-8");
  const skinDoc = parser.parseFromString(skinXml, "text/xml");

  const labels = skinDoc.getElementsByTagName("Label");
  let labelsFound = 0;
  for (const label of labels) {
    const name = label.getAttribute("name");
    if (name === "no_lrc_title") {
      style.titleColor = argbToCss(label.getAttribute("textcolor")!);
      labelsFound++;
    } else if (name === "no_lrc_artist") {
      style.artistColor = argbToCss(label.getAttribute("textcolor")!);
      labelsFound++;
    }
    if (labelsFound >= 2) break;
  }

  const slideTexts = skinDoc.getElementsByTagName("SlideText");
  for (const text of slideTexts) {
    if (text.getAttribute("name") === "new_lyrc") {
      style.lrcColor = argbToCss(text.getAttribute("textcolor")!);
      break;
    }
  }

  const buttons = skinDoc.getElementsByTagName("Button");
  let btnsFound = 0;
  for (const btn of buttons) {
    const name = btn.getAttribute("name");
    btnsFound++; // Simpler casing
    switch (name) {
      case "previous": {
        style.prevButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "toplay": {
        style.playButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "topause": {
        style.pauseButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "next": {
        style.nextButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "like": {
        // We only accept first two like btns.
        if (style.lovedButton) {
          btnsFound--;
          break;
        }
        if (style.loveButton) {
          style.lovedButton = extractBtnImagesFromElement(btn) ?? undefined;
        } else {
          style.loveButton = extractBtnImagesFromElement(btn) ?? undefined;
        }
        break;
      }
      case "favour": {
        if (style.favourButton) {
          style.favouredButton = extractBtnImagesFromElement(btn) ?? undefined;
        } else {
          style.favourButton = extractBtnImagesFromElement(btn) ?? undefined;
        }
        break;
      }
      case "volume": {
        style.volumeButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "volume_mute": {
        style.volumeMutedButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "show_list": {
        style.listButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "window_close": {
        style.closeButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      case "toweb": {
        style.toWebButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      }
      default:
        btnsFound--;
        break;
    }
    if (btnsFound >= 13) break;
  }

  const listStyle: Partial<MiniPlayerStyle["list"]> = {
    background: listBgColor,
    itemBackground: listItemBgColor,
    hoverBackground: listHoverBgColor,
    selectedBackground: listSelectedBgColor,
    playingBackground: listPlayingBgColor,
    scrollBar: listScrollBarBgColor,
  };

  const playLists = skinDoc.getElementsByTagName("PlayList");
  for (const el of playLists) {
    if (el.getAttribute("name") === "play_list") {
      listStyle.color = argbToCss(el.getAttribute("itemtextcolor")!);
      listStyle.hoverColor = argbToCss(el.getAttribute("itemhottextcolor")!);
      listStyle.selectedColor = argbToCss(el.getAttribute("itemselectedtextcolor")!);
      break;
    }
  }

  const listElXml = listElBuf.toString("utf-8");
  const listDoc = parser.parseFromString(listElXml, "text/xml");

  const listLabels = listDoc.getElementsByTagName("Label");
  for (const label of listLabels) {
    const name = label.getAttribute("name");
    if (name === "list_title") {
      break;
    }
  }

  const listBtns = listDoc.getElementsByTagName("Button");
  btnsFound = 0;
  for (const btn of listBtns) {
    const name = btn.getAttribute("name");
    btnsFound++; // Simpler casing
    switch (name) {
      case "list_play":
        listStyle.playButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      case "list_pause":
        listStyle.pauseButton = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      case "dj_info":
        listStyle.radioIcon = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      case "dj_highlight":
        listStyle.radioHoverIcon = extractBtnImagesFromElement(btn) ?? undefined;
        break;
      default:
        btnsFound--;
        break;
    }
    if (btnsFound >= 4) break;
  }

  style.list = listStyle as MiniPlayerStyle["list"];

  updateStyle(style as MiniPlayerStyle);
});

let miniPlayerEvents: Mount<MiniPlayerContract>["emit"] | null = null;

function sendToMiniPlayer(event: string, data: unknown) {
  if (!miniPlayerEvents) return;
  const emit = miniPlayerEvents as unknown as Record<string, (payload: unknown) => void>;
  emit[event]?.(data);
}

export function updatePlayInfo(info: MiniPlayerPlayInfo | null) {
  playInfo = info;
  sendToMiniPlayer("playInfoUpdate", info);
}

export function updateCoverUrl(url: string | null) {
  coverUrl = url;
  sendToMiniPlayer("coverUpdate", url);
}

export function updateLikeMark(liked: MiniPlayerLikeMark) {
  likeMark = liked;
  sendToMiniPlayer("likeUpdate", liked);
}

export function updateFavour(favourited: boolean) {
  favour = favourited;
  sendToMiniPlayer("favourUpdate", favourited);
}

export function updateMute(muted: boolean) {
  mute = muted;
  sendToMiniPlayer("muteUpdate", muted);
}

export function updatePlayState(playing: boolean) {
  playState = { playing };
  sendToMiniPlayer("playStateUpdate", playState);
}

export function updateListData(items: MiniPlayerListElement[], cp: string | null) {
  listItems = items;
  currentPlay = cp;
  sendToMiniPlayer("listUpdate", { items, currentPlay });
}

export function updateTogetherStatus(status: MiniPlayerTogetherStatus) {
  togetherStatus = status;
  sendToMiniPlayer("togetherStatusUpdate", status);
}

export function showVolume(volume: number, muted: boolean) {
  sendToMiniPlayer("showVolume", [volume, muted]);
}

export function updateStyle(newStyle: MiniPlayerStyle | null) {
  style = newStyle ?? defaultStyle;
  LOGGER.debug({ custom: newStyle !== null }, "Applied mini player style");
  sendToMiniPlayer("styleUpdate", newStyle);
}

export function setMiniPlayerFont(font: string | null) {
  sendToMiniPlayer("setFont", font);
}

export function getFullState(): MiniPlayerFullState {
  return {
    playInfo,
    coverUrl,
    likeMark,
    favour,
    mute,
    currentPlay,
    playState,
    listItems,
    togetherStatus,
    style,
    font,
  };
}

const miniPlayerWindowOptions = {
  width: 310,
  height: 50 + 340, // Total size: Main + List
  transparent: true,
  hasShadow: false,
  frame: false,
  resizable: false,
  show: false,
  roundedCorners: false,
  title: "Open Orpheus Mini Player",
  webPreferences: {
    partition: "open-orpheus",
    preload: join(import.meta.dirname, "mini-player.cjs"),
  },
} satisfies BrowserWindowConstructorOptions;

function setupMiniPlayerWindow(wnd: BrowserWindow): BrowserWindow {
  LOGGER.debug(
    { windowId: ManagedWindow.fromBrowserWindow(wnd)?.id },
    "Loading mini player window"
  );
  void wnd.loadURL(guiUrl("/mini-player")).catch((error) => {
    LOGGER.error({ err: toError(error) }, "Failed to load mini player window");
  });

  const mount = mountIpcHandlers<MiniPlayerContract>(wnd.webContents, "miniPlayer", {
    requestFullUpdate: async () => getFullState(),
    dragWindow: async () => {
      if (wnd.isDestroyed()) return;
      const hwnd = wnd.getNativeWindowHandle();
      dragWindow(hwnd);
    },
    fireCall: async (event, cmd, ...args) => {
      sendIfAlive(mainWindow, CHANNEL_CALL, cmd, ...args);
    },
  });
  miniPlayerEvents = mount.emit;
  wnd.on("closed", () => {
    miniPlayerEvents = null;
  });

  registerInputRegionHandlers(wnd);
  registerLyricsHandlers(wnd);
  return wnd;
}

/** Closing the window asks the player to close, unless it is being dismissed. */
function notifyMiniPlayerClose() {
  sendIfAlive(mainWindow, CHANNEL_CALL, "player.onrequestclose", "");
}

class MiniPlayerWindow extends ManagedWindow {
  constructor() {
    super();
    this.useWindowSession("mini_player");
    this.setData("name", "mini_player");
    this.requestCloseApproval(notifyMiniPlayerClose);
    setupMiniPlayerWindow(this.createBrowserWindow(miniPlayerWindowOptions));
    LOGGER.info({ windowId: this.id }, "Mini player window created");
  }
}

class MiniPlayerOnDemandWindow extends OnDemandWindow {
  constructor() {
    super();
    this.useWindowSession("mini_player");
    this.setData("name", "mini_player");
    this.requestCloseApproval(notifyMiniPlayerClose);
  }

  createWindow(): BrowserWindow {
    const wnd = setupMiniPlayerWindow(this.createBrowserWindow(miniPlayerWindowOptions));
    LOGGER.debug({ windowId: this.id }, "Mini player window created on demand");
    return wnd;
  }
}

/** `"on-demand"` destroys the window when hidden; anything else keeps it. */
function createWindowForLifecycle(value: unknown): ManagedWindow {
  return value === "on-demand" ? new MiniPlayerOnDemandWindow() : new MiniPlayerWindow();
}

let lifecycleSwitchRegistered = false;

/**
 * React to lifecycle changes without a restart.
 *
 * Registered from the startup path rather than at module scope: this module is
 * evaluated before `settings.initialize()` creates the settings emitter.
 */
function registerLifecycleSwitch() {
  if (lifecycleSwitchRegistered) return;
  lifecycleSwitchRegistered = true;

  settingsEvents.on("change", (e) => {
    if (e.data.key !== SETTINGS.kWindowLifecycle || !window) return;
    window = switchWindowPolicy(window, () => createWindowForLifecycle(e.data.value));
    LOGGER.info({ lifecycle: e.data.value }, "Mini player window lifecycle changed");
  });
}

export let window: ManagedWindow;
export default async function createMiniPlayerWindow() {
  const lifecycle = await settings.get(SETTINGS.kWindowLifecycle);
  window = createWindowForLifecycle(lifecycle);
  LOGGER.debug({ lifecycle }, "Configured mini player window lifecycle");
  registerLifecycleSwitch();
}
