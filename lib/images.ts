/**
 * Photos are resized in the browser before upload: one full-size version
 * for the item page and one small thumbnail for the grid. Uploading a 6MB
 * phone photo straight from the camera is what makes these pages slow, so
 * we never do it.
 */

const MIN_WIDTH = 1200;
export const PHOTO_MIN_WIDTH = MIN_WIDTH;

/**
 * A photo's fingerprint: the first 20 hex digits of the SHA-256 of the file
 * she picked, before any resizing. The same photo picked again gives the same
 * one, so an upload cut off halfway can simply be run again and what already
 * made it is skipped. It lives in the stored file's name — `f<fp>-<stamp>` —
 * so the board can tell from paths it already has, with no column to keep.
 */
export async function fingerprint(file: Blob): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(hash)].slice(0, 10).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** the fingerprint in a stored path, or null for one named before they existed */
export const fingerprintOf = (path: string) => path.match(/\/f([0-9a-f]{20})-/)?.[1] ?? null;

/** the start of a new file name: the fingerprint carried on, where there is one */
export const namePrefix = (fp: string | null) => (fp ? `f${fp}-` : "");

/** a decoded photo, the right way up, and how to let go of it */
type Decoded = { src: CanvasImageSource; width: number; height: number; close: () => void };

/**
 * A phone stores a photo the way the sensor saw it and adds a note — the
 * EXIF orientation — saying which way is up. Drawing onto a canvas drops
 * the note, so if the browser did not turn the pixels while decoding, the
 * photo is saved sideways for good. createImageBitmap is asked to apply
 * the note outright; only a browser without it falls back to <img>, which
 * every current one turns as well.
 */
async function decode(file: File): Promise<Decoded> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { src: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch { /* an option this browser does not know, or a format it cannot decode this way */ }
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("unreadable"));
    el.src = URL.createObjectURL(file);
  });
  return { src: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(img.src) };
}

/**
 * Encode a canvas as WebP — or, where the browser cannot write WebP, as JPEG.
 * Safari (every iPhone) cannot: asked for "image/webp" it hands back a
 * lossless PNG instead of failing, 20-30 times the size. So the result's
 * type is checked, and anything but WebP is encoded again as JPEG at the
 * same quality.
 */
async function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  const as = (type: string) => new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), type, quality));
  const webp = await as("image/webp");
  return webp.type === "image/webp" ? webp : as("image/jpeg");
}

/** the file ending and upload options for an encoded photo */
export const photoExt = (b: Blob) => (b.type === "image/webp" ? "webp" : "jpg");
export const uploadOpts = (b: Blob) => ({ contentType: b.type || "image/jpeg" });

async function scaleTo(d: Decoded, maxW: number, quality: number): Promise<Blob> {
  const scale = Math.min(1, maxW / d.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(d.width * scale);
  canvas.height = Math.round(d.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(d.src, 0, 0, canvas.width, canvas.height);
  return encode(canvas, quality);
}

/**
 * The thumbnail: what every card in the grid shows. A card is up to ~190
 * points wide on a phone, and an iPhone draws 3 pixels per point, so it
 * wants ~570 pixels across. 320 was stretched to nearly double and looked
 * blurry — items could not be made out. 640 covers it, at ~50KB a photo.
 */
const THUMB_W = 640, THUMB_Q = 0.8;

export type Prepared = { full: Blob; thumb: Blob; width: number };

/**
 * The saved photo, turned a quarter turn clockwise: both sizes again, from
 * the full-size file. For the book photographed lying on its side — the
 * EXIF note only knows which way the phone was held, not which way the
 * thing in front of it was.
 */
export async function rotated(full: Blob): Promise<Prepared> {
  const d = await decode(new File([full], "full", { type: full.type || "image/jpeg" }));
  try {
    const turn = (maxW: number, quality: number): Promise<Blob> => {
      // the long side becomes the short one, so the cap is on the turned width
      const scale = Math.min(1, maxW / d.height);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(d.height * scale);
      canvas.height = Math.round(d.width * scale);
      const ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.translate(canvas.width, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(d.src, 0, 0, canvas.height, canvas.width);
      return encode(canvas, quality);
    };
    const fullOut = await turn(1400, 0.82);
    const thumb = await turn(THUMB_W, THUMB_Q);
    return { full: fullOut, thumb, width: d.height };
  } finally {
    d.close();
  }
}

/** throws "too_small" if the original is below the quality bar */
export async function prepare(file: File): Promise<Prepared> {
  const d = await decode(file);
  try {
    // the bar is on the longer side: a portrait shot is as good a photo as
    // the same one turned, and its width is the short side
    if (Math.max(d.width, d.height) < MIN_WIDTH) throw new Error("too_small");
    const full = await scaleTo(d, 1400, 0.82);
    const thumb = await scaleTo(d, THUMB_W, THUMB_Q);
    return { full, thumb, width: d.width };
  } finally {
    d.close();
  }
}
