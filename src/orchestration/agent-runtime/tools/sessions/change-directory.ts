import { createHash } from "node:crypto";
import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { executionEnvironmentOf } from "../environment/local-environment.js";
import { movedDataNotice, movedInputOf } from "../files/tool-paths.js";
import type { AdvertisedTool, RuntimeTool, ToolResult } from "../types.js";

const CHANGE_DIRECTORY_TOOL_NAME = "change_directory";

const log = Log.create({ service: "change-directory" });

/** The advertised form of the tool that moves a chat to another existing directory (ARCH-DIRECTORIES-027), for the
 *  tree check `has` (ARCH-CONTEXT-033). */
const changeDirectoryToolDefinition = (has: CapabilityCheck): AdvertisedTool => ({
  name: CHANGE_DIRECTORY_TOOL_NAME,
  action: "ui_meta",
  description: `Move this chat to an existing directory${has("bash") ? ", for example a worktree that you created" : ""}. Relative paths resolve from the current directory. The calls of your next message run there${startsAgents(has) ? ", and new children start there; running children keep theirs" : ""}. Make it the only tool call of its message.${has("bash") ? " Before you remove a worktree that you work in, move back out of it." : ""}`,
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "The directory to move to." } },
    required: ["path"],
    additionalProperties: false,
  },
  isConcurrencySafe: false,
  directOnly: "It must be the only call of its message.",
});

/** A short, content-free identity of a directory for diagnostics. */
const directoryId = (directory: string): string => createHash("sha256").update(directory).digest("hex").slice(0, 12);

/** The one record of a move, written once the result that records it is durable. */
export function recordExecutionDirectoryMove(sessionId: string, from: string, to: string): void {
  log.info("execution directory moved", { sessionId, from: directoryId(from), to: directoryId(to) });
}

function refuse(kind: "shared-message" | "invalid-target", sessionId: string | undefined, content: string): ToolResult {
  log.info("execution directory move refused", { sessionId, kind });
  return { content, outcome: "error" };
}

/**
 * Moves the chat. The call waits for its assistant message to commit, so it knows every call of that message, and it
 * is refused unless it is the only one: the calls beside it would run in a directory that the message did not state.
 * The result carries the canonical target in `executionDirectory`; the conversation records it, and the move takes
 * effect when that result is recorded. Fails with a reason for a missing target or one that is not a directory.
 */
export const createChangeDirectoryTool = (has: CapabilityCheck): RuntimeTool => ({
  ...changeDirectoryToolDefinition(has),
  deferUntilAssistantCommitted: true,
  prepareAdmission: async (input, context) => {
    const path = typeof input.path === "string" ? await movedInputOf(context, input.path) : undefined;
    return path === undefined ? {} : { repair: { input: { ...input, path }, notice: movedDataNotice(context, [path]) } };
  },
  async execute(input, context): Promise<ToolResult> {
    const calls = context.messageCallCount?.() ?? 1;
    if (calls > 1) {
      return refuse("shared-message", context.sessionId, `${CHANGE_DIRECTORY_TOOL_NAME} must be the only tool call of its message, and this message holds ${calls} calls. The directory stays ${context.executionCwd}. Call it again in a message of its own.`);
    }
    const requested = typeof input.path === "string" ? input.path : "";
    if (requested.length === 0) return refuse("invalid-target", context.sessionId, "Give the directory to move to in `path`.");
    let target: string;
    try {
      target = await executionEnvironmentOf(context).directory(context.executionCwd, requested, "target directory");
    } catch (error) {
      return refuse("invalid-target", context.sessionId, `${errorMessage(error)}. The directory stays ${context.executionCwd}.`);
    }
    if (target === context.executionCwd) return { content: `This session already runs in ${target}.`, outcome: "ok" };
    return {
      content: `This session now runs in ${target}. The calls of your next message run there, and relative paths resolve from it. Move back out of it before you remove it.`,
      outcome: "ok",
      executionDirectory: target,
    };
  },
});
