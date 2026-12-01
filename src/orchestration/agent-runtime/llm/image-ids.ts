/**
 * Content-hash ids of the images that a request shows its model (PI-INTERACTION-193). Every provider conversion sends
 * an image with a text label next to it that names its id, so the model can name the image to a tool, such as one
 * that forwards the image to another agent. The id is a function of the image bytes alone: one image has one id in
 * every request, retry, and prepared copy, so the labels never break a prompt-cache prefix. Nothing stored carries an
 * id; a request derives them, so a recorded request and its reconstruction stay without labels.
 */

/** The image part shape of both user content and tool results. */
export interface ImagePart {
  readonly type: "image";
  readonly mediaType: string;
  /** The bytes, base64. */
  readonly data: string;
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
  return labelText(IMAGE_IDS.of(image));
}

function labelText(id: string): string {
  return `[image id ${id}]`;
}

/**
 * The images of one served request, by id. A provider conversion labels exactly the images that its request sends
 * (an image that a model without image input receives as a placeholder, a tool result that pairing drops, or a route
 * that sends text alone labels none), so the labeler of the request is the record of what it sent. The calls of the
 * response resolve the ids that they name only against this request.
 */
export interface ServedImages {
  /** Starts the record of a request as it goes out and returns the labeler that its conversion calls for each image
   *  that it sends. The images of the request before are forgotten. */
  request(): ImageLabeler;
  /** The image with `id` that the request sent, or undefined. */
  resolve(id: string): ImagePart | undefined;
}

export function createServedImages(ids: ImageIds = IMAGE_IDS): ServedImages {
  let served = new Map<string, ImagePart>();
  return {
    request() {
      const current = new Map<string, ImagePart>();
      served = current;
      return (image) => {
        const id = ids.of(image);
        current.set(id, image);
        return labelText(id);
      };
    },
    resolve: (id) => served.get(id),
  };
}
