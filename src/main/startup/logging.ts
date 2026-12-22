import { SETTINGS } from "@shared/settings";
import { SETTINGS_DEFAULTS } from "@shared/settings/defaults";

import { setAppLogToFile } from "../logger";
import { events, kv } from "../settings";

/**
 * Apply the "write Netease Cloud Music's logs to the log file" setting and
 * keep the file-pipeline filter in sync with later changes.
 *
 * Called after `settings.initialize()`, which creates both the store and the
 * event emitter. The setting only affects the file sink; console output keeps
 * the NCM records.
 */
export async function initializeLogSettings(): Promise<void> {
  const apply = (value: unknown) => setAppLogToFile(value === true);
  apply(await kv.get(SETTINGS.kAppLogToFile));
  events.on("change", ({ data }) => {
    if (data.key === SETTINGS.kAppLogToFile) apply(data.value);
  });
  events.on("delete", ({ data }) => {
    if (data.key === SETTINGS.kAppLogToFile) {
      apply(SETTINGS_DEFAULTS[SETTINGS.kAppLogToFile]);
    }
  });
}
