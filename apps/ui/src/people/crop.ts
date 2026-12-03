import { AVATAR_EDGE_PX, AVATAR_QUALITIES, squareCropRect } from "./avatar-model";

/** The most the server keeps for a photo (`MAX_AVATAR_CHARS` in the API), as the data URL's length. */
const MAX_CHARS = 60_000;

export type CropResult = { ok: true; dataUrl: string } | { ok: false; reason: "unreadable" | "too-large" };

type Source = CanvasImageSource & { width: number; height: number };

async function decode(file: Blob): Promise<Source> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      // Fall through to an image element, which reads a few formats bitmaps won't.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return Object.assign(image, { width: image.naturalWidth, height: image.naturalHeight });
  } finally {
    URL.revokeObjectURL(url);
  }
}

const toDataUrl = (canvas: HTMLCanvasElement, quality: number) => canvas.toDataURL("image/jpeg", quality);

/**
 * Turns whatever photo someone picked into the small square the server keeps: a centred crop, 128 pixels
 * on a side, as JPEG. Done in the browser so a phone photo never crosses the wire.
 */
export async function cropAvatarFile(file: Blob): Promise<CropResult> {
  let source: Source;
  try {
    source = await decode(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const { sx, sy, side } = squareCropRect(source.width, source.height);
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_EDGE_PX;
  canvas.height = AVATAR_EDGE_PX;
  const context = canvas.getContext("2d");
  if (side < 1 || !context) return { ok: false, reason: "unreadable" };
  // JPEG has no transparency: a transparent PNG lands on white rather than black.
  context.fillStyle = "white";
  context.fillRect(0, 0, AVATAR_EDGE_PX, AVATAR_EDGE_PX);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, sx, sy, side, side, 0, 0, AVATAR_EDGE_PX, AVATAR_EDGE_PX);
  if ("close" in source && typeof source.close === "function") source.close();
  for (const quality of AVATAR_QUALITIES) {
    const dataUrl = toDataUrl(canvas, quality);
    if (!dataUrl.startsWith("data:image/jpeg")) return { ok: false, reason: "unreadable" };
    if (dataUrl.length <= MAX_CHARS) return { ok: true, dataUrl };
  }
  return { ok: false, reason: "too-large" };
}
