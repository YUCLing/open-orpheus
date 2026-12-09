/** Identity and metadata shared by every format. */
export interface PackageMeta {
  name: string;
  version: string;
  appId?: string;
  productName?: string;
  license: string;
  homepage: string;
  summary?: string;
  description: string;
  maintainer?: string;
}
