/**
 * What a session knows of a script that left its tool call: its identity in
 * the process records and in the durable background index, and the notice for
 * one that a crash ended (ARCH-TOOLS-080).
 */

import { randomUUID } from "node:crypto";

import { Log } from "../../../../infra/diagnostics/log.js";
import { scriptTitle } from "../../../../infra/substrate/output/tools/displays/code.js";
import type { AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { readRunningCommands } from "../../runtime-facts/background-index-projection.js";
import type { BackgroundWorkMeta, BackgroundWorkResult, ToolCallIdentity } from "./background-work-types.js";

const log = Log.create({ service: "background-scripts" });

/** The start of a script's process id. The durable record of background work
 *  has no kind, so the id tells a script from a command. */
const SCRIPT_PROCESS_PREFIX = "code-bg-";
const SCRIPT_WORK_TYPE = "code_script";
/** The element of a script's completion notice, which its type names. */
export const SCRIPT_NOTICE_TAG = `${SCRIPT_WORK_TYPE}_notification`;

/** One notice for each script, so a repeat after a crash commits once. */
const noticeKey = (toolUseId: string): string => `code-script:${toolUseId}`;

/** The identity of a script that leaves its call. */
export function backgroundScriptMeta({ code, toolUseId, ...identity }: { readonly code: string; readonly toolUseId: string } & ToolCallIdentity): BackgroundWorkMeta {
  return {
    id: `${SCRIPT_PROCESS_PREFIX}${randomUUID().slice(0, 8)}`,
    type: SCRIPT_WORK_TYPE,
    description: scriptTitle(code),
    toolUseId,
    notificationKey: noticeKey(toolUseId),
    leftItsCall: true,
    ...identity,
  };
}

/** Each script that its session records as running and that this host does not `own`, with the result that its notice
 *  states: the process that ran it crashed. */
export async function lostScripts(reader: AsyncEventReadSurface, sessionId: string, owns: (processId: string) => boolean): Promise<{ readonly meta: BackgroundWorkMeta; readonly startedAtMs: number; readonly result: BackgroundWorkResult }[]> {
  const records = [...(await readRunningCommands(reader, sessionId)).values()];
  return records.filter(({ processId }) => processId.startsWith(SCRIPT_PROCESS_PREFIX) && !owns(processId)).map((record) => {
    log.info("a crash ended a background script", { sessionId, processId: record.processId, toolUseId: record.toolUseId });
    return {
      meta: {
        id: record.processId,
        type: SCRIPT_WORK_TYPE,
        description: record.description,
        toolUseId: record.toolUseId,
        notificationKey: noticeKey(record.toolUseId),
        leftItsCall: true,
        ...(record.parentToolUseId ? { parentToolUseId: record.parentToolUseId } : {}),
        ...(record.modelRequestId ? { modelRequestId: record.modelRequestId } : {}),
      },
      startedAtMs: record.startedAtMs,
      result: {
        status: "failed",
        content: "The script ended without a result, because Flywheel stopped unexpectedly while it ran. It saved no variables and no store() values. The effects of the tool calls that it made remain. Check them before you run it again.",
      },
    };
  });
}
