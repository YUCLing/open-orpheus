<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Label } from "$lib/components/ui/label";
  import { getBridge } from "$lib/bridge";
  import { versions } from "$lib/env";
  import type { ManageContract } from "@shared/contracts/manage-api";
  import * as settings from "$lib/settings";
  import { SETTINGS } from "@shared/settings";

  import MessageCircleWarning from "@lucide/svelte/icons/message-circle-warning";
  import ScrollText from "@lucide/svelte/icons/scroll-text";

  const api = getBridge<ManageContract>("manage");
  let appLogToFilePromise = $state(settings.get(SETTINGS.kAppLogToFile) as Promise<boolean>);
</script>

<h1 class="text-2xl font-bold">调试</h1>
<p class="mt-2 text-gray-700">Open Orpheus 的高级调试选项。</p>
<div class="mt-4">
  <Button
    class="cursor-pointer"
    href="https://github.com/YUCLing/open-orpheus/issues/new/choose"
    target="_blank"><MessageCircleWarning />前往报告问题</Button
  >
  <Button class="cursor-pointer" onclick={() => api.openLogFolder()}
    ><ScrollText />打开日志目录</Button
  >
</div>
<div>
  <Button variant="link" class="mt-4 cursor-pointer" onclick={() => api.gpu.openInfo()}
    >打开 chrome://gpu</Button
  >
  <Button variant="link" class="mt-4 cursor-pointer" onclick={() => api.menu.enableDefaultMenu()}
    >启用 Electron 默认菜单</Button
  >
</div>
{#await appLogToFilePromise then appLogToFile}
  <Label
    class="mt-4 flex items-start gap-3 rounded-lg border p-3 hover:bg-accent/50 has-aria-checked:border-blue-600 has-aria-checked:bg-blue-50 dark:has-aria-checked:border-blue-900 dark:has-aria-checked:bg-blue-950"
  >
    <Checkbox
      id="app-log-to-file"
      bind:checked={
        () => appLogToFile ?? false,
        (v) => {
          settings.set(SETTINGS.kAppLogToFile, v);
          appLogToFilePromise = Promise.resolve(v);
        }
      }
      class="data-[state=checked]:border-blue-600 data-[state=checked]:bg-blue-600 data-[state=checked]:text-white dark:data-[state=checked]:border-blue-700 dark:data-[state=checked]:bg-blue-700"
    />
    <div class="grid gap-1.5 font-normal">
      <p class="text-sm leading-none font-medium">输出网易云音乐日志到日志文件</p>
      <p class="text-sm text-muted-foreground">
        开启后，网易云音乐自身的日志会被写入 Open Orpheus 的日志文件。此选项不影响控制台输出。
      </p>
    </div>
  </Label>
{/await}
<p class="mt-2 text-sm text-gray-400">
  Node.JS {versions.node} | Chromium {versions.chrome} | Electron {versions.electron}
</p>
