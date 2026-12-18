/**
 * Content-hash ids of the images that a request shows its model (PI-INTERACTION-193). Every provider conversion sends
 * an image with a text label next to it that names its id, so the model can name the image to a tool, such as one
 * that forwards the image to another agent. The id is a function of the image bytes alone: one image has one id in
 * every request, retry, and prepared copy, so the labels never break a prompt-cache prefix. Nothing stored carries an
 * id; a request derives them, so a recorded request and its reconstruction stay without labels. When the producing tool
 * recorded what the image shows, the label also names it (PI-AGENT-169, ARCH-CONTEXT-048), so images that a provider
 * pools apart from their results stay distinguishable.
 */

/** The image part shape of both user content and tool results. */
export interface ImagePart {
  readonly type: "image";
  readonly mediaType: string;
  /** The bytes, base64. */
  readonly data: string;
  /** What the image shows, such as a cwd-relative file path, as the producing tool recorded it. */
  readonly source?: string;
}

const ID_PATTERN = /^img-[0-9a-f]{12}$/;

/** Whether `value` has the form of an image id, such as `img-3f2a9c1b7d4e`. */
export function isImageId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/** The id of each image part, computed once per part. */
export interface ImageIds {
  of(image: ImagePart): string;
}

function sha256Hex(data: string): string {
  return new Bun.CryptoHasher("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

/** An id is `img-` and the first 12 hex digits of the SHA-256 of the decoded bytes. History keeps each part as one
 *  object from its append on, so a cache keyed by the part hashes each image once, not once per request; the cache
 *  holds no part that the history no longer holds. `digest` is the hash function. */
export function createImageIds(digest: (data: string) => string = sha256Hex): ImageIds {
  const ids = new WeakMap<ImagePart, string>();
  return {
    of(image) {
      const known = ids.get(image);
      if (known !== undefined) return known;
      const id = `img-${digest(image.data).slice(0, 12)}`;
      ids.set(image, id);
      return id;
    },
  };
}

const IMAGE_IDS = createImageIds();

/** The text that a conversion sends immediately before an image it sends. */
export type ImageLabeler = (image: ImagePart) => string;

/** The label of `image` for a conversion whose request records nothing (`StreamOptions.labelImage`). */
export function imageLabel(image: ImagePart): string {
  return labelText(IMAGE_IDS.of(image), image);
}

/** A part without a source keeps the label of every build before sources, so a stored history keeps its cache prefix. */
function labelText(id: string, { source }: ImagePart): string {
  return source === undefined ? `[image id ${id}]` : `[image id ${id}: ${source}]`;
}

/** Loads the images of the calling agent's committed conversation, independent of the provider's context. */
export type ReadConversationImages = () => Promise<Iterable<ImagePart>>;

/** Tools can name an image even after masking, an image limit or a context reset removed it (PI-INTERACTION-193). */
export interface ServedImages {
  /** Starts a fresh lookup. The conversion labels only the images sent to the model. */
  request(readConversationImages?: ReadConversationImages): ImageLabeler;
  /** A sent image resolves at once. Other ids share one lazy history read per request, when available. */
  resolve(id: string): ImagePart | undefined | Promise<ImagePart | undefined>;
}

/** Keeps the labeler and history lookup scoped to the same request, including across retries. */
export function createServedImages(ids: ImageIds = IMAGE_IDS): ServedImages {
  let resolve: ServedImages["resolve"] = () => undefined;
  return {
    request(readConversationImages) {
      const current = new Map<string, ImagePart>();
      let loaded: Promise<void> | undefined;
      resolve = (id) => {
        const image = current.get(id);
        if (image || !readConversationImages) return image;
        loaded ??= readConversationImages().then((images) => {
          for (const part of images) current.set(ids.of(part), part);
        });
        return loaded.then(() => current.get(id));
      };
      return (image) => {
        const id = ids.of(image);
        current.set(id, image);
        return labelText(id, image);
      };
    },
    resolve: (id) => resolve(id),
  };
}
