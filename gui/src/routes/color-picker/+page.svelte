<script lang="ts">
  import { getBridge } from "$lib/bridge";
  import type { Color, ColorPickerContract } from "@shared/contracts/color-picker-api";
  import { USERDATA } from "@shared/userdata";
  import iro from "@jaames/iro";
  import Pipette from "@lucide/svelte/icons/pipette";
  import Paintbrush from "@lucide/svelte/icons/paintbrush";
  import RotateCcwClock from "@lucide/svelte/icons/rotate-ccw-clock";
  import { onMount } from "svelte";
  import { Input } from "$lib/components/ui/input";
  import { Button } from "$lib/components/ui/button";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import { get as getUserdata } from "$lib/userdata";

  type HexColor = `#${string}`;

  const COMMON_COLORS: HexColor[] = [
    // Grays
    "#000000",
    "#404040",
    "#808080",
    "#a6a6a6",
    "#d9d9d9",
    "#ffffff",

    // Spectrum
    "#ff0000",
    "#ff8000",
    "#ffff00",
    "#80ff00",
    "#00ff00",
    "#00ff80",
    "#00ffff",
    "#0080ff",
    "#0000ff",
    "#8000ff",
    "#ff00ff",
    "#ff0080",

    // Spectrum, half-white
    "#ff8080",
    "#ffc080",
    "#ffff80",
    "#c0ff80",
    "#80ff80",
    "#80ffc0",
    "#80ffff",
    "#80c0ff",
    "#8080ff",
    "#c080ff",
    "#ff80ff",
    "#ff80c0",
  ];

  const api = getBridge<ColorPickerContract>("picker");
  const eyeDropper = new EyeDropper();

  let iroContainer: HTMLDivElement | undefined = $state();
  let iroPicker: iro.ColorPicker | undefined;
  let hexColor: HexColor = $state("#ffffff");
  let historyColors: HexColor[] = $state([]);

  let debounceTimer: NodeJS.Timeout | undefined = undefined;

  $effect(() => {
    void hexColor;
    if (iroPicker && iroPicker.color.hexString !== hexColor) {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(applyNow, 500);
    }
  });

  function applyNow() {
    clearTimeout(debounceTimer);
    if (!iroPicker) return;
    iroPicker.color.hexString = hexColor;
  }

  function toColor(value: iro.Color): Color {
    return {
      hexString: value.hexString as `#${string}`,
      rgb: value.rgb,
      hsl: value.hsl,
    };
  }

  onMount(async () => {
    try {
      historyColors = (await getUserdata(USERDATA.kColorPickerHistory)) ?? [];
    } catch {
      /* History is optional; the picker must still open without it. */
    }

    const picker = (iroPicker = iro.ColorPicker(iroContainer!, {
      color: await api.initialValue(),
    }));
    const report = (value: iro.Color) => {
      void api.onColorChange(toColor(value));
    };
    picker.on("color:change", (value: iro.Color) => {
      hexColor = value.hexString as HexColor;
      report(value);
    });
    hexColor = picker.color.hexString as HexColor;
    // iro does not emit `color:change` for the constructor color, so report it
    // explicitly: main relies on this first event as the initial color.
    report(picker.color);
  });
</script>

<svelte:head>
  <title>颜色选择</title>
</svelte:head>

{#snippet colorGrid(colors: `#${string}`[])}
  {#if colors.length === 0}
    <div class="flex flex-1 items-center justify-center">
      <p class="text-sm text-gray-500">暂无颜色可选</p>
    </div>
  {:else}
    <div class="grid grid-cols-[repeat(auto-fit,1.5rem)] justify-center gap-2">
      {#each colors as color, i (i)}
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                class="size-6 cursor-pointer rounded border-2 border-black p-0"
                style="background-color: {color};"
                variant="ghost"
                aria-label={color}
                onclick={() => {
                  hexColor = color;
                  applyNow();
                }}
              ></Button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content>
            {color}
          </Tooltip.Content>
        </Tooltip.Root>
      {/each}
    </div>
  {/if}
{/snippet}

<div class="flex h-screen w-screen gap-4 p-4">
  <div class="flex flex-col items-center justify-evenly">
    <div bind:this={iroContainer}></div>
    <div class="mt-4 flex w-full gap-2">
      <Button
        variant="ghost"
        aria-label="拾取屏幕颜色"
        onclick={async () => {
          try {
            const color = await eyeDropper.open();
            if (!color.sRGBHex) return;
            hexColor = color.sRGBHex as HexColor;
          } catch {
            /* empty */
          }
        }}><Pipette /></Button
      >
      <Input type="text" bind:value={hexColor} onblur={applyNow} spellcheck={false} />
      <Button
        onclick={() => {
          applyNow();
          const clr = iroPicker?.color;
          if (!clr) return;
          api.save(toColor(clr));
        }}>确定</Button
      >
    </div>
  </div>
  <div class="flex flex-1 flex-col gap-2">
    <h1 class="flex gap-1"><Paintbrush class="size-6" />常见颜色</h1>
    {@render colorGrid(COMMON_COLORS)}
    <h1 class="flex gap-1"><RotateCcwClock class="size-6" />历史选择</h1>
    {@render colorGrid(historyColors)}
  </div>
</div>
