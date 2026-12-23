import { resultImages } from "../../../infra/providers/llm/tool-output-part-schema.js";
import type { UserMessageImage } from "../../../infra/substrate/events/output-blocks.js";
import { nestedCallImages, resultImageCalls } from "../../../infra/substrate/output/tools/row-images.js";
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js";
import { readStoredImages } from "../../../infra/substrate/stored-images.js";
import { blockIdentity, rawToolUseId } from "../../../protocol/transcript/block-identity.js";
import { decodeRecoverableCheckpoint, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, finalizedToolResultCheckpointKey } from "./finalized-tool-result-checkpoint-schema.js";

/** The image bytes of the live tool row `blockId` from the checkpoint of its result, which holds them until the
 *  conversation does. The row of a call inside a script reads the script's result. Undefined without a checkpoint.
 *  @throws {Error} When the checkpoint or a stored image does not read back. */
export async function readCheckpointedImages(store: AsyncEventStateReadSurface, sessionId: string, conversationId: string, blockId: string): Promise<UserMessageImage[] | undefined> {
  const toolUseId = blockId.slice(blockIdentity({ kind: "tool", id: "" }).length);
  const call = rawToolUseId(toolUseId);
  const key = finalizedToolResultCheckpointKey(conversationId, call);
  const cell = (await store.readInFlight(sessionId, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, key)).find((row) => row.key === key);
  if (!cell) return undefined;
  const checkpoint = decodeRecoverableCheckpoint(cell.payload);
  const images = resultImages("version" in checkpoint && checkpoint.version === 3 ? await readStoredImages(store, sessionId, checkpoint.content) : checkpoint.content);
  const shown = toolUseId === call ? images : nestedCallImages(toolUseId, resultImageCalls(checkpoint.details), images);
  return shown.map(({ mediaType, data }) => ({ mediaType, data }));
}
