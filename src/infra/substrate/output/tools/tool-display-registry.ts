/**
 * Canonical display lookup for tool names. Per-tool ToolDisplay contracts
 * live in `displays/<name>.ts`; this module is their single registration
 * root. Adding a known display means importing it here and adding it to
 * the BUILT_IN array.
 *
 * Every tool Flywheel ships has an entry here, and a test holds that. Only a
 * tool Flywheel does not own (an MCP tool, or a name from an older history)
 * gets the fallback display, synthesized on first lookup and cached: a
 * command row named by the raw tool name.
 */

import { canonicalize } from "../../../providers/canonical-name.js";
import type { ToolAction } from "../../../definitions/workflow/workflow-types.js";
import { sanitizePresentationBody, sanitizePresentationText } from "../control-characters.js";
import { isRecord } from "../../../guards/record.js";
import { isHandoffPath } from "../../../platform/files/paths.js";
import { buildDisplay, defaultDetailFromInput } from "./build-display.js";
import { strField } from "./detail-helpers.js";
import { artifactDisplay } from "./displays/artifact.js";
import { askUserDisplay } from "./displays/ask-user.js";
import { bashDisplay } from "./displays/bash.js";
import { changeDirectoryDisplay } from "./displays/change-directory.js";
import { codeDisplay } from "./displays/code.js";
import { computerDisplay } from "./displays/computer.js";
import { papercutDisplay, papercutDisposeDisplay } from "./displays/papercut.js";
import { experimentDisplays } from "./displays/experiment.js";
import { definitionOverridesDisplay } from "./displays/definition-overrides.js";
import { iosSimulatorDisplay } from "./displays/ios-simulator.js";
import { editDisplay } from "./displays/edit.js";
import { generateImageDisplay } from "./displays/generate-image.js";
import { listDisplay } from "./displays/list.js";
import { readDisplay } from "./displays/read.js";
import { searchDisplay } from "./displays/search.js";
import { recallDisplay } from "./displays/recall.js";
import { mcpSearchDisplay } from "./displays/mcp-search.js";
import { mcpCallDisplay } from "./displays/mcp-call.js";
import { webDisplay } from "./displays/web.js";
import { workflowDisplay } from "./displays/workflow.js";
import { skillDisplay } from "./displays/skill.js";
import { memoryDisplay } from "./displays/memory.js";
import { sessionNoteDisplays } from "./displays/session-note.js";
import { skillManageDisplay } from "./displays/skill-manage.js";
import { stepDisplay } from "./displays/step.js";
import { subagentDisplay } from "./displays/subagent.js";
import { writeDisplay } from "./displays/write.js";
import { handoffDisplay } from "./displays/handoff.js";
import { historicalBackgroundDisplay } from "./displays/background.js";
import { processDisplay } from "./displays/process.js";
import { listSessionsDisplay, messageSessionDisplay } from "./displays/message-session.js";
import { modelsDisplay } from "./displays/models.js";
import { benchmarkDisplay } from "./displays/benchmark.js";
import type { ToolDisplay, ToolPresentation, ToolPresentationContext, ToolRowPresentation } from "./types.js";

const BUILT_IN: readonly ToolDisplay[] = [
  readDisplay,
  writeDisplay,
  editDisplay,
  bashDisplay,
  changeDirectoryDisplay,
  codeDisplay,
  computerDisplay,
  papercutDisplay,
  papercutDisposeDisplay,
  ...experimentDisplays,
  definitionOverridesDisplay,
  iosSimulatorDisplay,
  artifactDisplay,
  generateImageDisplay,
  searchDisplay,
  recallDisplay,
  mcpSearchDisplay,
  mcpCallDisplay,
  webDisplay,
  listDisplay,
  handoffDisplay,
  subagentDisplay,
  workflowDisplay,
  stepDisplay,
  skillDisplay,
  skillManageDisplay,
  memoryDisplay,
  ...sessionNoteDisplays,
  askUserDisplay,
  historicalBackgroundDisplay,
  processDisplay,
  messageSessionDisplay,
  listSessionsDisplay,
  modelsDisplay,
  benchmarkDisplay,
];

const displays = new Map<string, ToolDisplay>([
  ...BUILT_IN.map((display): [string, ToolDisplay] => [canonicalize(display.name), display]),
  // Remove after 2027-10-30: transcripts that builds before 2026-10-30 wrote for gpt-6-luna hold `exec` shell calls.
  ["exec", bashDisplay],
  ["apply_patch", editDisplay],
]);
const fallbacks = new Map<string, ToolDisplay>();

/** How a call that read a short-form tool's contract presents (PI-AGENT-131). Its result decides this, never its
 *  input: the same empty input runs a full-form tool. The row takes a lookup action, not its tool's own, so every
 *  client groups it as a read even when the tool itself runs commands or bookkeeping; a lookup is not a file
 *  read, so it never merges into a neighbouring file-read row. */
export function contractReadRow(toolName: string): ToolRowPresentation & { readonly action: ToolAction } {
  const read: ToolPresentation = { name: "Read", detail: `${canonicalize(toolName)} tool contract`, readKind: "contract" };
  return { presentation: read, action: "search" };
}

export function getToolDisplay(name: string): ToolDisplay {
  const cn = canonicalize(name);
  return displays.get(cn) ?? fallbacks.get(cn) ?? synthesizeFallback(cn, name);
}

function getToolDisplayName(name: string, input?: unknown): string {
  const cn = canonicalize(name);
  if ((cn === "write" || cn === "edit") && isRecord(input) && isHandoffPath(strField(input, "path"))) return "Write Handoff";
  // mcp__* names get their "MCP <server>" label from synthesizeFallback.
  return getToolDisplay(name).displayName;
}

/** The row field a call's input declares about mutating project files. Live,
 *  streamed, reopened, and child-session rows all derive it here, so a shell
 *  mutation reads as file changes on every path that builds its row. */
export function declaredMutationField(toolName: string, input: unknown): { readonly declaresMutation?: true } {
  return isRecord(input) && getToolDisplay(toolName).declaresMutation?.(input) === true ? { declaresMutation: true } : {};
}

/** Whether a call is transcript-hidden plumbing. Live, streamed, and
 *  reopened rows all decide it here. */
export function isHiddenFromTranscript(display: ToolDisplay, input: unknown): boolean {
  const hidden = display.hiddenFromTranscript;
  return typeof hidden === "function" ? hidden(isRecord(input) ? input : {}) : hidden === true;
}

/** The row field that states the session a call addresses. Live, streamed,
 *  reopened, and child-session rows all derive it here, so the transcript
 *  projection names the row by that session's current title on every path. */
export function targetSessionField(toolName: string, input: unknown): { readonly targetSessionId?: string } {
  const target = isRecord(input) ? getToolDisplay(toolName).targetSession?.(input) : undefined;
  return target === undefined ? {} : { targetSessionId: target };
}

/** Single boundary from a tool invocation to its canonical presentation. The
 *  raw tool name stays the machine identity; this returns what the user reads.
 *  Status and result metadata are deliberately not inputs: a row keeps one
 *  name while pending, completed, failed, blocked, or interrupted. A call whose
 *  input names no operation yet still gets the neutral family name, so every
 *  placed row has one. */
export function resolveToolRowPresentation(toolName: string, input: unknown, executionCwd: string, context?: ToolPresentationContext): ToolRowPresentation {
  const record = isRecord(input) ? input : {};
  const presentation = resolvePresentationIfReady(toolName, input, executionCwd, context)
    ?? { name: sanitizePresentationText(getToolDisplayName(toolName, record)), detail: "" };
  return { presentation };
}

/** Resolve declared fields when available. Callers must not use absence to
 * decide whether a transcript row exists. */
function resolvePresentationIfReady(toolName: string, input: unknown, executionCwd: string, context?: ToolPresentationContext): ToolPresentation | null {
  const record = isRecord(input) ? input : {};
  const display = getToolDisplay(toolName);
  if (display.getPresentation) {
    const resolved = display.getPresentation(record, executionCwd, context);
    return resolved === "input_not_ready" ? null : sanitizePresentation(resolved);
  }
  const detail = display.getDetail(record, executionCwd);
  return detail ? sanitizePresentation({ name: getToolDisplayName(toolName, record), detail }) : null;
}

/** A detail under a summary is what opening the row shows (PI-INTERACTION-198),
 *  so it keeps its line breaks and indentation; a detail that heads its row
 *  reads as one line. */
function sanitizePresentation({ name, detail, summary, ...operation }: ToolPresentation): ToolPresentation {
  return summary === undefined
    ? { ...operation, name: sanitizePresentationText(name), detail: sanitizePresentationText(detail) }
    : { ...operation, name: sanitizePresentationText(name), detail: sanitizePresentationBody(detail), summary: sanitizePresentationText(summary) };
}

function synthesizeFallback(cn: string, originalName: string): ToolDisplay {
  const displayName = cn.startsWith("mcp__") ? `MCP ${cn.slice(5).split("__")[0]}` : originalName;
  const display = buildDisplay({
    name: cn,
    action: "shell_exec",
    displayName,
    getDetail: defaultDetailFromInput,
  });
  fallbacks.set(cn, display);
  return display;
}
