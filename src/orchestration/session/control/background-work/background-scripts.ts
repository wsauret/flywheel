/**
 * What a session knows of a script that left its tool call: its identity in
 * the process records and in the durable background index, and the notice for
 * one that a crash ended (ARCH-TOOLS-080).
 */

import { randomUUID } from "node:crypto";

import { Log } from "../../../../infra/diagnostics/log.js";
import { scriptTitle } from "../../../../infra/substrate/output/tools/displays/code.js";
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { readRunningCommands } from "../../runtime-facts/background-index-projection.js";
import { SAVED_WORK_IN_FLIGHT_KIND, type SavedWorkRow } from "../saved-work.js";
import type { BackgroundWorkMeta, BackgroundWorkResult, ToolCallIdentity } from "./background-work-types.js";

const log = Log.create({ service: "background-scripts" });

/** The start of a script's process id. The durable record of background work
 *  has no kind, so the id tells a script from a command. */
const SCRIPT_PROCESS_PREFIX = "code-bg-";
/** A script keeps its process record, but has no client controls (PI-INTERACTION-149). */
export function isBackgroundScript(processId: string): boolean {
  return processId.startsWith(SCRIPT_PROCESS_PREFIX);
}

const SCRIPT_WORK_TYPE = "code_script";
/** The element of a script's completion notice, which its type names. */
export const SCRIPT_NOTICE_TAG = `${SCRIPT_WORK_TYPE}_notification`;

/** One notice for each script, so a repeat after a crash commits once. */
const noticeKey = (toolUseId: string): string => `code-script:${toolUseId}`;

/** The identity of a script that leaves its call with this `code`, or that left it earlier, as a record of it states it:
 *  the background index, or the row of a script that a planned replacement saved. */
export function backgroundScriptMeta({ toolUseId, parentToolUseId, modelRequestId, ...script }: { readonly toolUseId: string } & ToolCallIdentity & ({ readonly code: string } | Pick<SavedWorkRow, "processId" | "description">)): BackgroundWorkMeta & { readonly notificationKey: string } {
  const { processId, description } = "code" in script ? { processId: `${SCRIPT_PROCESS_PREFIX}${randomUUID().slice(0, 8)}`, description: scriptTitle(script.code) } : script;
  return {
    id: processId,
    type: SCRIPT_WORK_TYPE,
    description,
    toolUseId,
    notificationKey: noticeKey(toolUseId),
    leftItsCall: true,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(modelRequestId ? { modelRequestId } : {}),
  };
}

/** Each script that its session records as running, that this host does not `own`, and that no planned replacement saved,
 *  with the result that its notice states: the process that ran it crashed. A saved script has a row until its end is
 *  recorded, and the host that adopts the row reports it. */
export async function lostScripts(reader: AsyncEventStateReadSurface, sessionId: string, owns: (processId: string) => boolean): Promise<{ readonly meta: BackgroundWorkMeta; readonly startedAtMs: number; readonly result: BackgroundWorkResult }[]> {
  const records = [...(await readRunningCommands(reader, sessionId)).values()];
  if (records.length === 0) return [];
  const saved = new Set((await reader.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND)).map(({ key }) => key));
  return records.filter(({ processId }) => isBackgroundScript(processId) && !owns(processId) && !saved.has(processId)).map((record) => {
    log.info("a crash ended a background script", { sessionId, processId: record.processId, toolUseId: record.toolUseId });
    return {
      meta: backgroundScriptMeta(record),
      startedAtMs: record.startedAtMs,
      result: {
        status: "failed",
        content: "The script ended without a result, because Flywheel stopped unexpectedly while it ran. It saved no variables and no store() values. The effects of the tool calls that it made remain. Check them before you run it again.",
      },
    };
  });
}
