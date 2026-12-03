<script lang="ts">
  import { getBridge } from "$lib/bridge";
  import type { Color, ColorPickerContract } from "@shared/contracts/color-picker-api";
  import iro from "@jaames/iro";
  import Pipette from "@lucide/svelte/icons/pipette";
  import { onMount } from "svelte";
  import { Input } from "$lib/components/ui/input";
  import { Button } from "$lib/components/ui/button";

  const api = getBridge<ColorPickerContract>("picker");
  const eyeDropper = new EyeDropper();

  let iroContainer: HTMLDivElement | undefined = $state();
  let iroPicker: iro.ColorPicker | undefined;
  let hexColor: string = $state("#ffffff");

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
    const picker = (iroPicker = iro.ColorPicker(iroContainer!, {
      color: await api.initialValue(),
    }));
    const report = (value: iro.Color) => {
      void api.onColorChange(toColor(value));
    };
    picker.on("color:change", (value: iro.Color) => {
      hexColor = value.hexString;
      report(value);
    });
    hexColor = picker.color.hexString;
    // iro does not emit `color:change` for the constructor color, so report it
    // explicitly: main relies on this first event as the initial color.
    report(picker.color);
  });
</script>

<svelte:head>
  <title>颜色选择</title>
</svelte:head>

<div class="flex h-screen w-screen flex-col items-center justify-evenly p-4">
  <div bind:this={iroContainer}></div>
  <div class="mt-4 flex w-full gap-2">
    <Button
      variant="ghost"
      aria-label="拾取屏幕颜色"
      onclick={async () => {
        try {
          const color = await eyeDropper.open();
          if (!color.sRGBHex) return;
          hexColor = color.sRGBHex;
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
