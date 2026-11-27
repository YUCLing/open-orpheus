import type { InputRegion } from "@shared/types/input-region";

export type { InputRegion };

export interface InputRegionContract {
  setInputRegions(regions: InputRegion[]): Promise<boolean>;
}
