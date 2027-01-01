<script lang="ts">
  import { getBridge } from "$lib/bridge";
  import { Button } from "$lib/components/ui/button";
  import { cn } from "$lib/utils";
  import type { TogetherInviteContract } from "@shared/contracts/together-invite";

  const api = getBridge<TogetherInviteContract>("invite");

  let darkTheme = $state(false);

  api.events.skinchange((name) => {
    darkTheme = name === "dark";
  });

  let paramsPromise = $state(api.getParams());
</script>

{#await paramsPromise then params}
  <div class={cn("h-screen", darkTheme && "bg-gray-900 text-white")}>
    <div class="flex px-4 py-2 [app-region:drag]">
      <img src="gui://skin/mini/together/logo_{darkTheme ? 'white' : 'black'}.svg" alt="Logo" />
      <div class="flex-1 text-right">
        <Button
          variant="link"
          class="cursor-pointer px-0 [app-region:none]"
          onclick={() => api.sendAction("no")}
          ><img
            src="gui://skin/mini/together/close_{darkTheme ? 'black' : 'white'}.svg"
            alt="Close"
          /></Button
        >
      </div>
    </div>
    <div class="flex items-center gap-2 px-4">
      <img
        class="size-12 rounded-full"
        src={params.avatarUrl ?? "gui://skin/mini/together/default.png"}
        alt="Avatar"
      />
      <div class="min-w-0 flex-1 shrink whitespace-nowrap">
        <p class="overflow-hidden text-ellipsis" title={params.desc}>{params.desc}</p>
        <p class="overflow-hidden text-sm text-ellipsis opacity-50" title={params.subDesc}>
          {params.subDesc}
        </p>
      </div>
      <Button variant="link" class="cursor-pointer px-0" onclick={() => api.sendAction("yes")}
        ><img src="gui://skin/mini/together/bt_accept.svg" alt="Accept" /></Button
      >
      <Button variant="link" class="cursor-pointer px-0" onclick={() => api.sendAction("no")}
        ><img
          class="filter-[invert(1)]"
          src="gui://skin/mini/together/bt_neglect.svg"
          alt="Neglect"
        /></Button
      >
    </div>
  </div>
{/await}
