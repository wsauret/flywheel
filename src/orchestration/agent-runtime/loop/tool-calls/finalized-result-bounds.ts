import { Schema } from "effect";
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import { asRecord } from "../../../../infra/guards/record.js";
import { MutationEvidenceSchema } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js";
import { truncateUtf8Prefix } from "../../../../infra/substrate/output/text/truncate-output.js";
import { MAX_FINALIZED_IMAGE_BYTES } from "../../tools/results/truncation.js";
import type { ToolResult } from "../../tools/types.js";

const MAX_FINALIZED_DETAILS_BYTES = 30_000;

interface TruncatedStructuredDisplay {
  readonly truncated: true;
  readonly preview: string;
}

interface BoundedContent {
  readonly content: LlmToolOutputPart[];
  readonly imageCalls?: readonly string[];
}

/** Bounds the image bytes of a result, and with each image that it omits, the id in `imageCalls` of the call that
 *  made the image. */
export function boundFinalizedContent(content: readonly LlmToolOutputPart[], imageCalls: ToolResult["imageCalls"]): BoundedContent {
  let imageBytes = 0;
  let images = 0;
  let omitted = 0;
  const keptCalls: string[] = [];
  const bounded = content.flatMap((part): LlmToolOutputPart[] => {
    if (part.type !== "image") return [part];
    const bytes = Buffer.byteLength(part.data);
    const call = imageCalls?.[images++];
    if (imageBytes + bytes > MAX_FINALIZED_IMAGE_BYTES) {
      omitted += 1;
      return [];
    }
    imageBytes += bytes;
    if (call !== undefined) keptCalls.push(call);
    return [part];
  });
  if (omitted > 0) bounded.push({ type: "text", text: `[${omitted} image part${omitted === 1 ? "" : "s"} omitted because the finalized result exceeded its ${MAX_FINALIZED_IMAGE_BYTES}-byte image bound]` });
  return { content: bounded, ...(keptCalls.length > 0 ? { imageCalls: keptCalls } : {}) };
}

/** Keep the longest UTF-8 prefix whose encoded envelope fits, including JSON escapes. */
function boundedPreview<T>(raw: string, envelope: (preview: string) => T): T {
  let fits = 0;
  let exceeds = MAX_FINALIZED_DETAILS_BYTES + 1;
  while (exceeds - fits > 1) {
    const budget = Math.floor((fits + exceeds) / 2);
    const encoded = JSON.stringify(envelope(truncateUtf8Prefix(raw, budget)));
    if (Buffer.byteLength(encoded) <= MAX_FINALIZED_DETAILS_BYTES) fits = budget;
    else exceeds = budget;
  }
  return envelope(truncateUtf8Prefix(raw, fits));
}

/** Preserve reader text as text. A generic metadata preview would make the row fall back to model instructions. */
function boundStructuredDisplay<T>(value: T) {
  const raw = JSON.stringify(value);
  if (raw === undefined || Buffer.byteLength(raw) <= MAX_FINALIZED_DETAILS_BYTES) return value;
  const details = asRecord(value);
  if (typeof details?.displayContent === "string") {
    const title = typeof details.targetName === "string" ? truncateUtf8Prefix(details.targetName, 2048) : undefined;
    return boundedPreview(details.displayContent, preview => ({
      ...(title ? { targetName: title } : {}),
      displayContent: `${preview}\n[Output truncated]`,
    }));
  }
  return boundedPreview(raw, (preview): TruncatedStructuredDisplay => ({ truncated: true, preview }));
}

const decodeMutationEvidence = Schema.decodeUnknownSync(MutationEvidenceSchema, { onExcessProperty: "error" });

/** Bounds the details of a result, except its mutation evidence, which has bounds of its own. */
export function boundCanonicalDetails<Value>(value: Value) {
  const details = asRecord(value);
  if (details?.mutationEvidence === undefined) return boundStructuredDisplay(value);

  const mutationEvidence = decodeMutationEvidence(details.mutationEvidence);
  const genericDetails = Object.fromEntries(
    Object.entries(details).filter(([key]) => key !== "mutationEvidence"),
  );
  const bounded = boundStructuredDisplay(genericDetails);
  return { ...bounded, mutationEvidence };
}
