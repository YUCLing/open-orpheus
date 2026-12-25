/// <reference types="user-agent-data-types" />

import type { ConfigurationModule } from "@open-orpheus/plugin-api/configuration";

export const mount: ConfigurationModule["mount"] = (root) => {
  let el: HTMLElement;

  el = document.createElement("p");
  el.append("使用以下快捷键可打开React DevTools：");
  root.append(el);

  el = document.createElement("ol");

  const isMac = navigator.userAgentData?.platform === "macOS";

  let item: HTMLElement;
  item = document.createElement("li");
  item.append(isMac ? "Option + F12 / ⌥ + F12" : "Alt + F12");
  el.append(item);

  item = document.createElement("li");
  item.append(isMac ? "Cmd + Option + Shift + I / ⌘ + ⌥ + ⇧ + I" : "Ctrl + Shift + Alt + I");
  el.append(item);

  root.append(el);
};
