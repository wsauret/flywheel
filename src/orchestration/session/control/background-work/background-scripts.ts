/**
 * What a session knows of a script that left its tool call: its identity in
 * the process records and in the durable background index (ARCH-TOOLS-080).
 * Also the notice for each script and command that a crash ended (PI-AGENT-033).
 */

import { randomUUID } from "node:crypto";

import { Log } from "../../../../infra/diagnostics/log.js";
import { scriptTitle } from "../../../../infra/substrate/output/tools/displays/code.js";
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { watchEndKey } from "../../../../infra/substrate/events/watch-notices.js";
import { isPersonShellId } from "../../../../infra/substrate/person-shell.js";
import { unseenEnd, type BackgroundCommandRecord } from "../../../../infra/substrate/runtime-facts/runtime-fact-types.js";
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../command-handover.js";
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../conversation/queued-background-notifications.js";
import { readRunningCommands } from "../../runtime-facts/background-index-projection.js";
import { SAVED_WORK_IN_FLIGHT_KIND, type SavedWorkRow } from "../saved-work.js";
import { formatWatchEnded } from "./background-work-notifications.js";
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

type RunningRecord = Extract<BackgroundCommandRecord, { state: "running" }>;

function commandMeta({ processId, toolUseId, description, summary, parentToolUseId, modelRequestId, watch }: RunningRecord): BackgroundWorkMeta & { readonly notificationKey: string } {
  return {
    id: processId,
    type: "background_command",
    description,
    toolUseId,
    notificationKey: watch ? watchEndKey(processId) : `command:${processId}`,
    ...(summary === undefined ? {} : { summary }),
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(modelRequestId ? { modelRequestId } : {}),
    ...(watch ? { watch } : {}),
  };
}

const LOST_SCRIPT = "The script ended without a result, because Flywheel stopped unexpectedly while it ran. It saved no variables and no store() values. The effects of the tool calls that it made remain. Check them before you run it again.";
const LOST_COMMAND = "The command ended without a recorded exit status, because Flywheel stopped unexpectedly while it ran. It may have partly completed. Check its effects before you run it again.";

function lostContent({ processId, description, summary, watch }: RunningRecord, reboot: boolean): string {
  if (isBackgroundScript(processId)) return LOST_SCRIPT;
  const reason = reboot ? "This local command was interrupted. The computer rebooted. The cause is unknown. Check for partial effects and reduce the work before retrying." : LOST_COMMAND;
  return watch ? formatWatchEnded({ processId, description, ...(summary === undefined ? {} : { commandSummary: summary }), summary: reason, dropped: 0, unfinished: "", stoppedByPerson: false }) : reason;
}

/** Whether the end of the recorded work is the runtime's to report when the runtime crashed. A person's command owes no
 *  agent a notice, and the report of a saved script covers a command that it awaits. */
function endsWithRuntime(record: BackgroundCommandRecord): record is RunningRecord {
  if (record.state !== "running") return false;
  return isBackgroundScript(record.processId) || (record.owner === "host" && !record.awaited && !isPersonShellId(record.toolUseId));
}

/** Work that a crash ended, with the result that its notice states and the record of its end. */
interface LostWork {
  readonly meta: BackgroundWorkMeta & { readonly notificationKey: string };
  readonly result: BackgroundWorkResult;
  readonly record: BackgroundCommandRecord;
}

/** Each script and each command of an agent that its session records as running, that this host does not `own`, and that
 *  no planned replacement moved: the process that ran it crashed. Work that a replacement moved has a row until its end
 *  is recorded, and the host that adopts the row reports it. Work whose notice is held already ended.
 *  A reboot sweep reports only local commands. The host still reports scripts at attach. */
export async function lostWork(reader: AsyncEventStateReadSurface, sessionId: string, owns: (processId: string) => boolean, cause: "crash" | "reboot" = "crash"): Promise<LostWork[]> {
  const records = [...(await readRunningCommands(reader, sessionId)).values()].filter(endsWithRuntime).filter(record => cause !== "reboot" || !isBackgroundScript(record.processId));
  if (records.length === 0) return [];
  const rows = await Promise.all([
    reader.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND),
    reader.readInFlight(sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND),
    reader.readInFlight(sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND),
  ]);
  const accounted = new Set(rows.flat().map(({ key }) => key));
  return records.flatMap((running) => {
    const { processId, toolUseId } = running;
    const meta = isBackgroundScript(processId) ? backgroundScriptMeta(running) : commandMeta(running);
    if (owns(processId) || accounted.has(processId) || accounted.has(meta.notificationKey)) return [];
    log.info("a crash ended background work", { sessionId, processId, toolUseId, type: meta.type, cause });
    return [{ meta, result: { status: "failed", content: lostContent(running, cause === "reboot") }, record: unseenEnd(running) }];
  });
}
