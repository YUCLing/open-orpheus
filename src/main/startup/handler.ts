import { parseLocalFile, parseWebCommand, raceArgument } from "@main/arguments";
import { setStartupTask } from "@main/lifecycle";
import { sendIfAlive } from "@main/util/send";
import { mainWindow } from "@main/window";
import { CHANNEL_CALL } from "@shared/channel";

type PreventableEvent = {
  preventDefault: () => void;
};

export function openFileHandler(e: PreventableEvent, path: string) {
  e.preventDefault();
  LOGGER.debug({ file: path }, "Received an open-file request");
  setStartupTask({
    type: "openFile",
    file: path,
  });
  sendIfAlive(mainWindow, CHANNEL_CALL, "ipc.onipcmessagerecived", 2, path);
}

export function openUrlHandler(e: PreventableEvent, url: string) {
  if (!url.startsWith("orpheus://")) return;
  e.preventDefault();
  LOGGER.debug({ url: url.split("?")[0] }, "Received an open-url request");
  setStartupTask({
    type: "openUrl",
    url,
  });
  sendIfAlive(mainWindow, CHANNEL_CALL, "ipc.onipcmessagerecived", 3, url);
}

export async function secondInstanceHandler(e: unknown, argv: string[]) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const cmd = await raceArgument<[number, string]>(async (arg) => {
    const webCmd = parseWebCommand(arg);
    if (webCmd) return [3, webCmd];
    const localFile = await parseLocalFile(arg);
    if (localFile) return [2, localFile];
    return null;
  }, argv);
  LOGGER.debug({ command: cmd?.[0] ?? null }, "Handled a second-instance launch");
  if (cmd) {
    sendIfAlive(mainWindow, CHANNEL_CALL, "ipc.onipcmessagerecived", ...cmd);
    return;
  }
  sendIfAlive(mainWindow, CHANNEL_CALL, "ipc.onipcmessagerecived", 1, null);
}
