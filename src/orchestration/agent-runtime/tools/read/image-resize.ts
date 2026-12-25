/**
 * Image resizing for the read tool and for images the terminal attaches to a
 * message, so both cost the model the same.
 *
 * Uses sharp to fit every image within the provider limits and to store and
 * resend it in its smallest faithful encoding.
 *
 * sharp is loaded lazily so compiled binaries can start even when Bun cannot
 * load the native module from the standalone bundle. Compiled installs ship a
 * vendored sharp runtime next to the executable, which we load on demand when
 * the bundled import path is unavailable.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { nativeAssetDir } from "../../../../infra/platform/native-assets.js";
import { ATTACHMENT_LIMITS } from "../../../../protocol/client/chat/attachments.js";

type SharpFactory = typeof import("sharp").default;

/** An image whose bytes the decoder read, fitted within the provider limits. */
interface ResizedImage {
  readonly kind: "decoded";
  readonly data: string;
  readonly mimeType: string;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly width: number;
  readonly height: number;
  readonly wasResized: boolean;
  /** The source had several frames or pages and only the first one was kept. */
  readonly firstFrameOnly: boolean;
}

/** Bytes that the decoder rejected. `reason` is the decoder's first message line. */
interface UnreadableImage {
  readonly kind: "unreadable";
  readonly reason: string;
}

/** The answer of `resizeImage`. `unavailable` means sharp could not load, so nothing is known about the bytes. */
export type ImageResizeResult = ResizedImage | UnreadableImage | { readonly kind: "unavailable" };

/** Claude scales a longer edge down to about this size and other providers to the same or less,
 *  so more pixels cost storage and upload and give the model nothing. */
const MAX_EDGE = ATTACHMENT_LIMITS.imageMaxEdge;
const WEBP_QUALITY = 90;
const QUALITY_STEPS = [85, 70, 55, 40] as const;
const SCALE_STEPS = [0.75, 0.5, 0.35, 0.25] as const;
/** The fallback when no PNG or WebP candidate fits the byte budget: JPEG at falling quality and scale, largest first. */
const JPEG_STEPS = [1, ...SCALE_STEPS].flatMap((scale) => QUALITY_STEPS.map((quality) => ({ scale, quality })));
const VENDORED_SHARP_ENTRY = ["node_modules", "sharp", "dist", "index.cjs"] as const;
const log = Log.create({ service: "image-resize" });

// Process-global because sharp's native bindings are dlopen'd once per process.
// Cached as a promise so concurrent callers await the single load in flight.
let sharpFactoryPromise: Promise<SharpFactory | null> | undefined;

function normalizeSharpModule(mod: unknown): SharpFactory | null {
  // External boundary: the lazily-loaded sharp module is `unknown`. sharp's
  // entry is the factory callable itself (CJS) or under `.default` (ESM
  // interop). We verify it is callable, then assert SharpFactory - TypeScript
  // narrows a function to `Function`, not to sharp's specific call signature,
  // and we accept the runtime contract that sharp's export IS that signature.
  if (typeof mod === "function") {
    // SAFETY: sharp's CJS export is the factory callable; verified callable above.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: sharp exposes an opaque CommonJS callable export
    return mod as typeof mod & SharpFactory;
  }
  if (mod && typeof mod === "object" && "default" in mod && typeof mod.default === "function") {
    // SAFETY: sharp's ESM-interop export puts the factory callable on `.default`; verified callable above.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: sharp exposes an opaque ESM default callable export
    return mod.default as typeof mod.default & SharpFactory;
  }
  return null;
}

function loadVendoredSharp(): SharpFactory | null {
  const entryPath = join(nativeAssetDir(), ...VENDORED_SHARP_ENTRY);
  if (!existsSync(entryPath)) return null;

  try {
    const requireFromEntry = createRequire(entryPath);
    const mod: unknown = requireFromEntry(entryPath);
    return normalizeSharpModule(mod);
  } catch (err) {
    log.info("vendored sharp load failed", { entryPath, error: errorMessage(err), errorDetail: errorDetail(err) });
    return null;
  }
}

async function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpFactoryPromise) {
    const vendored = loadVendoredSharp();
    sharpFactoryPromise = vendored
      ? Promise.resolve(vendored)
      : import("sharp")
        .then((mod) => normalizeSharpModule(mod))
        .catch((err) => {
          log.info("sharp import failed", { error: errorMessage(err), errorDetail: errorDetail(err) });
          return null;
        });
  }

  return sharpFactoryPromise;
}

/** Loads sharp on the calling thread and returns whether it loaded. The operating system validates sharp's native
 *  libraries at their first load in a process, and the loading thread waits for that: about 250 to 400 ms on macOS for
 *  files that no process loaded before. A Worker that calls this first takes the wait, and the first image read on
 *  another thread then only evaluates sharp's modules, which takes 10 to 20 ms. */
export async function loadImageDecoder(): Promise<boolean> {
  return await loadSharp() !== null;
}

/** The image formats every provider accepts, keyed by sharp's format name. */
const PROVIDER_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
]);

/**
 * Fits an image within the provider limits, re-encodes it into its smallest
 * fitting form, and labels it with the media type of its bytes. The file name
 * or extension that brought the bytes in plays no part: a WebP image saved as
 * `.png` returns `image/webp`, because a provider refuses a request whose
 * stated type disagrees with the bytes.
 *
 * The image keeps the smallest lossless form: its own bytes, when they are in
 * an accepted format and need no resize, or PNG at the highest compression.
 * WebP at quality 90 replaces it only when it is at most half that size, so a
 * photo shrinks while text and line art stay sharp. When none of these fits
 * the byte budget, JPEG at falling quality and scale does. Every candidate is
 * a full decode, so a truncated file that has a valid header is not sent.
 * Returns `unreadable` when the decoder rejects the bytes or reads a zero
 * dimension, and `unavailable` when sharp cannot load.
 */
export async function resizeImage(base64: string): Promise<ImageResizeResult> {
  return resizeImageWithin(base64, ATTACHMENT_LIMITS.imageMaxBytes);
}

/** Decode bytes or base64 as for resizeImage, selecting the encoding for the caller's base64 byte budget. */
export async function resizeImageWithin(input: string | Buffer, maxBytes: number): Promise<ImageResizeResult> {
  const sharp = await loadSharp();
  if (!sharp) return { kind: "unavailable" };

  const inputBuf = typeof input === "string" ? Buffer.from(input, "base64") : input;
  try {
    return await fitImage(sharp, inputBuf, maxBytes, typeof input === "string" ? input : undefined);
  } catch (err) {
    // The decoder's text can quote the input bytes, so it goes to the tool output and never to the log.
    const reason = errorMessage(err).split("\n", 1)[0] ?? "";
    log.info("image decode failed", { byteLength: inputBuf.byteLength, kind: "decode-failed" });
    return { kind: "unreadable", reason };
  }
}

/** The upright width and height of the image in `base64`, or undefined when sharp cannot load or cannot read the
 *  bytes. Reads the header only, so it decodes no pixels. */
export async function imageDimensions(base64: string): Promise<{ readonly width: number; readonly height: number } | undefined> {
  const sharp = await loadSharp();
  if (!sharp) return undefined;
  try {
    const { width, height } = (await sharp(Buffer.from(base64, "base64")).metadata()).autoOrient;
    return width > 0 && height > 0 ? { width, height } : undefined;
  } catch {
    return undefined;
  }
}

/** The first column and the first row in which a pixel reaches the highest opacity of the picture, which is where a
 *  window starts inside its transparent shadow. Both are 0 without an alpha channel. Undefined when sharp cannot load or
 *  cannot read the bytes. */
export async function firstOpaquePixel(bytes: Buffer): Promise<{ readonly left: number; readonly top: number } | undefined> {
  const sharp = await loadSharp();
  if (!sharp) return undefined;
  try {
    const { hasAlpha } = await sharp(bytes).metadata();
    if (!hasAlpha) return { left: 0, top: 0 };
    const { data, info: { width } } = await sharp(bytes).extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
    // Nearly every window has fully opaque pixels, which a native search finds without a pass over millions of pixels.
    const highest = data.includes(255) ? 255 : data.reduce((most, opacity) => Math.max(most, opacity), 0);
    const top = Math.floor(data.indexOf(highest) / width);
    let left = width;
    // Only a column before the best one so far can improve it.
    for (let row = top * width; row < data.length && left > 0; row += width) {
      const column = data.subarray(row, row + left).indexOf(highest);
      if (column >= 0) left = column;
    }
    return { left, top };
  } catch {
    return undefined;
  }
}

interface Candidate { readonly data: Buffer; readonly mimeType: string; readonly width: number; readonly height: number }

async function fitImage(sharp: SharpFactory, inputBuf: Buffer, maxBytes: number, base64?: string): Promise<ResizedImage | UnreadableImage> {
  const metadata = await sharp(inputBuf).metadata();
  // Upright dimensions: a phone photo stores landscape pixels with an EXIF orientation that turns them.
  const { width: origW, height: origH } = metadata.autoOrient;
  const animated = (metadata.pages ?? 1) > 1;
  if (origW === 0 || origH === 0) return { kind: "unreadable", reason: "the image has no width or height" };

  const fit = Math.min(1, MAX_EDGE / Math.max(origW, origH));
  const encode = async (scale: number, format: "png" | "webp" | "jpeg", quality?: number): Promise<Candidate> => {
    const pipeline = sharp(inputBuf).autoOrient().resize(Math.max(1, Math.round(origW * fit * scale)), Math.max(1, Math.round(origH * fit * scale)), { fit: "inside" });
    // PNG `effort` or `palette` would quantize colours, so the PNG candidate sets only its compression level.
    const encoded = format === "png" ? pipeline.png({ compressionLevel: 9 }) : format === "webp" ? pipeline.webp({ quality }) : pipeline.jpeg({ quality });
    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    return { data, mimeType: `image/${format}`, width: info.width, height: info.height };
  };
  const decoded = ({ data, mimeType, width, height }: Candidate): ResizedImage => ({
    kind: "decoded",
    data: data === inputBuf && base64 !== undefined ? base64 : data.toString("base64"),
    mimeType,
    originalWidth: origW,
    originalHeight: origH,
    width,
    height,
    wasResized: width !== origW || height !== origH,
    firstFrameOnly: animated && data !== inputBuf,
  });

  const [png, webp] = await Promise.all([encode(1, "png"), encode(1, "webp", WEBP_QUALITY)]);
  const originalType = metadata.format === undefined ? undefined : PROVIDER_MEDIA_TYPES.get(metadata.format);
  // Every encode keeps only the first frame and drops the orientation tag, so an animation keeps its own bytes when
  // they fit, and the original stands only when it is already upright.
  const original = originalType && fit === 1 && (metadata.orientation ?? 1) === 1
    ? { data: inputBuf, mimeType: originalType, width: origW, height: origH }
    : undefined;
  const lossless = original && (animated || original.data.byteLength <= png.data.byteLength) ? original : png;
  const chosen = animated && lossless === original ? original : webp.data.byteLength * 2 <= lossless.data.byteLength ? webp : lossless;
  const fitsInBudget = (buf: Buffer) => Math.ceil(buf.byteLength / 3) * 4 <= maxBytes;
  if (fitsInBudget(chosen.data)) return decoded(chosen);

  for (const { scale, quality } of JPEG_STEPS) {
    const jpeg = await encode(scale, "jpeg", quality);
    if (fitsInBudget(jpeg.data)) return decoded(jpeg);
  }
  return { kind: "unreadable", reason: "the image does not fit the byte limit" };
}
