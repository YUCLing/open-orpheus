/**
 * Get or set the image size of a Netease CDN URL.
 *
 * To get, leave `sizeOrWidth` and `height` empty.
 * To set, set `sizeOrWidth` and/or `height`. `imageView` must be dropped: the
 * CDN ignores `param` whenever it is present.
 *
 * @param url
 * @param sizeOrWidth If provided, sets the image size or width
 * @param height If provided, use this as the height, or `sizeOrWidth` will be used for height
 */
export function imageSize(url: string): [number, number] | null;
export function imageSize(url: string, sizeOrWidth: number, height?: number): string;
export function imageSize(
  url: string,
  sizeOrWidth?: number,
  height?: number
): string | [number, number] | null {
  const parsedUrl = new URL(url);
  if (typeof sizeOrWidth === "number") {
    height = height ?? sizeOrWidth;
    // `thumbnail` and `imageView` both take precedence over `param`, so the
    // requested size is discarded unless they are removed.
    parsedUrl.searchParams.delete("thumbnail");
    parsedUrl.searchParams.delete("imageView");
    parsedUrl.searchParams.set("param", `${sizeOrWidth}y${height}`);
    return parsedUrl.toString();
  } else {
    const param = parsedUrl.searchParams.get("param") ?? parsedUrl.searchParams.get("thumbnail");
    if (!param) return null;
    const [w, h] = param.split("y").map(Number);
    return [w, h];
  }
}
