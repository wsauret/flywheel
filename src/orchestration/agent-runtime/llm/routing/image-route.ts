/**
 * The image route contract (ARCH-PROVIDERS-096): what a provider declares beside its client factory when its accounts
 * can make pictures. An image model is no agent model, so nothing here names a role, a tier, or an effort.
 */

import type { AccessProviderCandidate } from "../../../../infra/providers/llm/access/access-provider.js";
import type { ModelFamily } from "../../../../infra/providers/llm/models/model-family.js";
import type { MeasuredUsageEntry } from "../../../../infra/providers/llm/usage/usage-entry.js";
import type { EffectiveProviderConnection } from "./client-factory.js";

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/** One picture that the request passes on, bounded as an image that the agent sees is. */
interface ReferenceImage {
  readonly mediaType: string;
  /** The bytes, base64. */
  readonly data: string;
}

export interface ImageRequest {
  readonly prompt: string;
  readonly references: readonly ReferenceImage[];
  /** Absent: the service chooses the size. */
  readonly size?: ImageSize;
}

/** What the service reports that one picture used, priced by the route that knows its rates. */
export interface ImageUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly price: MeasuredUsageEntry["price"];
}

/** A picture as the service made it, at full size. */
export interface GeneratedImage {
  readonly png: Buffer;
  /** Absent when the service reported none. */
  readonly usage?: ImageUsage;
}

/** One account's connection to an image service. `generate` makes one wire attempt and never retries. It rejects with
 *  an error that `normalizeProviderAttemptFailure` can classify, which keeps the service's own error as its cause, and
 *  with a plain error when the reply does not hold a picture. */
export interface ImageClient {
  generate(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage>;
}

/** The one image route of a provider. Every route that serves one image model names it by the same `model`, so its
 *  accounts can stand in for each other. */
export interface ImageRoute {
  readonly model: string;
  readonly family: ModelFamily;
  /** What the service refuses, which a caller checks before it spends: each edge divides by `edgeMultiple`. */
  readonly limits: { readonly edgeMultiple: number };
  /** Connects one candidate on the credentials that `connection` captured. */
  readonly connect: (build: { readonly candidate: AccessProviderCandidate; readonly connection: EffectiveProviderConnection }) => Promise<ImageClient>;
}

const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";
const PNG_HEADER_BYTES = 24;

/** The pixel size that the header of a PNG file states, or undefined when `bytes` are no PNG file. */
export function pngSize(bytes: Buffer): ImageSize | undefined {
  if (bytes.byteLength < PNG_HEADER_BYTES || bytes.toString("latin1", 0, PNG_SIGNATURE.length) !== PNG_SIGNATURE) return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
