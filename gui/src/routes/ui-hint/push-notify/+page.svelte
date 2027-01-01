<script lang="ts">
  import { getBridge } from "$lib/bridge";
  import { Button } from "$lib/components/ui/button";
  import type { PushNotifyContract } from "@shared/contracts/push-notify";
  import { getColor } from "colorthief";

  const api = getBridge<PushNotifyContract>("notify");

  let paramsPromise = $state(api.getParams());
  let primaryColor: string | null = $state(null);

  paramsPromise.then((params) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.addEventListener("load", () => {
      getColor(img).then((clr) => {
        if (!clr) return;
        if (clr.isLight) {
          const o = clr.oklch();
          primaryColor = `oklch(${o.l * 0.75} ${o.c} ${o.h})`;
          return;
        }
        primaryColor = clr.hex();
      });
    });
    img.src = params.cover;
  });
</script>

{#await paramsPromise then params}
  <div
    style="background-image: linear-gradient(to bottom, var(--primary-color), transparent 15%), url({params.cover});{primaryColor
      ? `--primary-color: ${primaryColor};`
      : ''}"
    class="group/notify z-10 flex h-screen w-screen flex-col bg-contain bg-no-repeat select-none [--primary-color:var(--color-blue-500)]"
  >
    <div class="flex items-center p-4 [app-region:drag]">
      <img class="h-4.5" src="gui://skin/mini/push/logo_with_name.svg" alt="Logo" />
      <div class="flex-1 text-right">
        <Button
          variant="link"
          class="mr-4 size-4.5 cursor-pointer p-0 [app-region:none]"
          onclick={() => api.showMenu()}
          ><img src="gui://skin/mini/push/btn_setting.svg" alt="Menu" /></Button
        >
        <Button
          variant="link"
          class="size-4.5 cursor-pointer p-0 [app-region:none]"
          onclick={() => api.close()}
          ><img src="gui://skin/mini/push/btn_close.svg" alt="Close" /></Button
        >
      </div>
    </div>
    <div
      class="flex flex-4 flex-col justify-end bg-linear-to-t from-(--primary-color) from-15% to-transparent px-4 group-hover/notify:from-75%"
    >
      <div
        class="mb-4 hidden border-b border-b-gray-300/10 pb-4 text-white group-hover/notify:block"
      >
        {#each params.songs as song, i (i)}
          <div class="flex items-start not-last:mb-3">
            <img class="mx-3" src="gui://skin/mini/push/{i + 1}.svg" alt="No." />
            <div>
              <p class="text-sm">{song.songName}</p>
              <p class="text-xs opacity-50">{song.artist}</p>
            </div>
          </div>
        {/each}
      </div>
      <div class="group-hover/notify:hidden">
        <h1 class="mb-4 flex items-center text-2xl font-bold text-white">
          <img
            class="mr-1 size-8"
            src="gui://skin/mini/push/date-{new Date().getDate()}.png"
            alt="Calendar"
          />
          {params.title}
        </h1>
      </div>
      <div>
        <p class="text-sm text-white opacity-75">{params.desc}</p>
        <Button
          variant="link"
          class="h-auto cursor-pointer p-0 text-xs text-white opacity-50"
          onclick={() => {
            api.sendAction("btn_1");
          }}>{params.btn_1_content}</Button
        >
      </div>
    </div>
    <div class="flex flex-1 items-end bg-(--primary-color) p-4">
      <Button
        class="hover:bg-unset h-10 w-full cursor-pointer rounded-full bg-white/10 group-hover/notify:bg-white group-hover/notify:text-(--primary-color)"
        onclick={() => api.sendAction("btn_2")}>{params.btn_2_content}</Button
      >
    </div>
  </div>
{/await}
