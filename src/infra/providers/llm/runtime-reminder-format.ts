import type { ConversationMessage } from "./conversation/conversation-message.js";

// The text format of the runtime reminders that history holds: what the producer
// (`createReminders`) writes and what every reader of history parses back.

export const ENVIRONMENT_HEADER = "# Runtime environment";
export const ENVIRONMENT_CHANGE_HEADER = "# Runtime environment change";
/** The line under the header when the facts are those of another computer than the one that runs the model client. A
 *  model client can state its own computer beside them, so the line says which facts count. Stored reminders hold this
 *  text, and their readers find the mark by it (`remote`), so a new wording must keep reading this one. */
export const REMOTE_ENVIRONMENT_INTRO = "Flywheel read these facts from the computer that runs your commands when this context started. They count for every command that you run. Another environment block can state a different platform, shell, or OS version: it describes the computer of the model client, where none of your commands run. A later change notice replaces each fact that it names.";

export const label = {
  platform: "Platform", osVersion: "OS release", shell: "Shell", workingDirectory: "Working directory",
  previousWorkingDirectory: "Previous working directory", gitRepo: "Git repository", worktree: "Linked git worktree",
} as const;

export function escapeEnvironment(value: string): string {
  return value.replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    // oxlint-disable-next-line no-control-regex -- boundary: filesystem and environment text can hold control characters, and each value must stay on its own line.
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (character) => `&#${character.charCodeAt(0)};`);
}

// The inverse of escapeEnvironment on its output. A raw "&lt;" decodes to "<", which escapes back to the same text,
// so a decoded value always renders the bytes it was read from.
function decodeEnvironment(value: string): string {
  return value.replace(/&lt;|&gt;|&#(\d+);/g, (entity, code: string | undefined) => {
    if (code === undefined) return entity === "&lt;" ? "<" : ">";
    const point = Number(code);
    return point <= 0x1f || (point >= 0x7f && point <= 0x9f) || point === 0x2028 || point === 0x2029 ? String.fromCharCode(point) : entity;
  });
}

/** A model id without the extended-context suffix that the engine spells the extended window with (`engineModelId`). */
export function withoutExtendedWindow(modelId: string): string {
  return modelId.replace(/\[1m\]$/i, "");
}

export const MODEL_OPENING = "The model that answers ";

/**
 * The facts that one runtime reminder states. Environment text is decoded from the reminder's escaping, so
 * escaping it again gives the reminder's bytes. A working directory can hold the redaction marker, because history
 * stores redacted reminders.
 */
export type RuntimeReminder =
  | {
    readonly kind: "environment"; readonly workingDirectory: string; readonly isWorktree: boolean; readonly isGitRepo: boolean;
    readonly platform: string; readonly osVersion: string;
    /** Absent when the reminder was written for an agent without the shell. */
    readonly shell?: string;
    /** The facts are those of another computer than the one that runs the model client. */
    readonly remote?: true;
  }
  /** Holds only the facts that changed. */
  | { readonly kind: "environment-update"; readonly workingDirectory?: string; readonly isWorktree?: boolean; readonly isGitRepo?: boolean }
  /** `contextWindow` is absent in the wording of builds before 2026-11-11, which stated no window. */
  | { readonly kind: "model"; readonly text: string; readonly modelId: string; readonly displayName?: string; readonly knowledgeCutoff?: string; readonly contextWindow?: number }
  | { readonly kind: "date"; readonly date: string; readonly changed: boolean };

export const fact = (name: string, value: string) => ` - ${name}: ${value}`;
export const yesNo = (value: boolean) => (value ? "yes" : "no");
export const worktreeLine = { yes: fact(label.worktree, "yes"), no: fact(label.worktree, "no") } as const;

export function dateText(date: string, changed: boolean): string {
  return changed
    ? `The local date is now ${date}. The user's clock already shows it, so use the new date without remarking on the change.`
    : `Current local date: ${date}.`;
}

const gitLine = new RegExp(`^ - ${label.gitRepo}: (yes|no)(?: \\(before: (?:yes|no)\\))?$`);

/** The git state that a line states, with or without its earlier value. */
function gitRepoIn(line: string): boolean | undefined {
  const value = gitLine.exec(line)?.[1];
  return value === undefined ? undefined : value === "yes";
}

const worktreeIn = (line: string) => (line === worktreeLine.yes ? true : line === worktreeLine.no ? false : undefined);

const environmentValue = (name: string, line: string) => line.startsWith(` - ${name}: `) ? line.slice(name.length + 5) : undefined;

function parseEnvironment(lines: readonly string[]): RuntimeReminder | undefined {
  let workingDirectory: string | undefined;
  let git: boolean | undefined;
  let worktree: boolean | undefined;
  let platform: string | undefined;
  let shell: string | undefined;
  let osVersion: string | undefined;
  for (const line of lines.slice(1)) {
    workingDirectory ??= environmentValue(label.workingDirectory, line);
    git ??= gitRepoIn(line);
    worktree ??= worktreeIn(line);
    platform ??= environmentValue(label.platform, line);
    shell ??= environmentValue(label.shell, line);
    osVersion ??= environmentValue(label.osVersion, line);
  }
  if (workingDirectory === undefined || git === undefined || platform === undefined || osVersion === undefined) return undefined;
  return {
    kind: "environment", workingDirectory: decodeEnvironment(workingDirectory), isWorktree: worktree === true, isGitRepo: git,
    platform: decodeEnvironment(platform), ...(shell === undefined ? {} : { shell: decodeEnvironment(shell) }), osVersion: decodeEnvironment(osVersion),
    ...(lines[1] === REMOTE_ENVIRONMENT_INTRO ? { remote: true } : {}),
  };
}

function parseEnvironmentChange(lines: readonly string[]): RuntimeReminder {
  let workingDirectory: string | undefined;
  let gitRepo: boolean | undefined;
  let worktree: boolean | undefined;
  for (const line of lines.slice(1)) {
    const changed = environmentValue(label.workingDirectory, line);
    if (changed !== undefined) workingDirectory = decodeEnvironment(changed);
    gitRepo = gitRepoIn(line) ?? gitRepo;
    worktree = worktreeIn(line) ?? worktree;
  }
  return {
    kind: "environment-update",
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    ...(gitRepo === undefined ? {} : { isGitRepo: gitRepo }),
    ...(worktree === undefined ? {} : { isWorktree: worktree }),
  };
}

const CONTEXT_WINDOW_SENTENCE = String.raw`(?: Its context window holds ([\d,]+) tokens\.)?`;
const NAMED_MODEL = new RegExp(String.raw`^The model that answers is (.+), with the model ID (\S+)\.(?: Its training data ends in (.+?)\.)?${CONTEXT_WINDOW_SENTENCE}$`);
const PLAIN_MODEL = new RegExp(String.raw`^The model that answers has the model ID (\S+)\.${CONTEXT_WINDOW_SENTENCE}$`);

const contextWindowOf = (tokens: string | undefined) => tokens === undefined ? {} : { contextWindow: Number(tokens.replaceAll(",", "")) };

function parseModel(body: string): RuntimeReminder | undefined {
  const named = NAMED_MODEL.exec(body);
  // SAFETY: groups 1 and 2 of the pattern are not optional, so a match captured both.
  if (named) return { kind: "model", text: body, modelId: named[2]!, displayName: named[1]!, ...(named[3] === undefined ? {} : { knowledgeCutoff: named[3] }), ...contextWindowOf(named[4]) };
  const plain = PLAIN_MODEL.exec(body);
  // SAFETY: group 1 of the pattern is not optional, so a match captured it.
  return plain ? { kind: "model", text: body, modelId: plain[1]!, ...contextWindowOf(plain[2]) } : undefined;
}

function parseDate(body: string): RuntimeReminder | undefined {
  const date = /\d{4}-\d{2}-\d{2}/.exec(body)?.[0];
  if (date === undefined) return undefined;
  for (const changed of [false, true]) if (body === dateText(date, changed)) return { kind: "date", date, changed };
  return undefined;
}

/** Reads the facts of one reminder entry that a route's reminders (`createReminders`) wrote, from its tagged content.
 *  Returns undefined for any other text. */
export function parseRuntimeReminder(content: string): RuntimeReminder | undefined {
  const body = /^<system-reminder>\n([\s\S]*)\n<\/system-reminder>\n?$/.exec(content)?.[1];
  if (body === undefined) return undefined;
  const lines = body.split("\n");
  if (lines[0] === ENVIRONMENT_HEADER) return parseEnvironment(lines);
  if (lines[0] === ENVIRONMENT_CHANGE_HEADER) return parseEnvironmentChange(lines);
  return body.startsWith(MODEL_OPENING) ? parseModel(body) : parseDate(body);
}

/** The reminder that a route wrote as `message`. An entry without framing holds at most a copy (ARCH-CONTEXT-053), such as
 *  a headless task that quotes one, so it states nothing. */
export function reminderIn(message: ConversationMessage): RuntimeReminder | undefined {
  if (message.kind !== "user" || message.framing === undefined || typeof message.content !== "string") return undefined;
  return parseRuntimeReminder(message.content);
}

/** Whether `content` is a model reminder that names `model`, as a request's history target names the model that
 *  serves it (`ProviderHistoryTarget.model`). The engine's spelling of the extended window names the same model. */
export function isModelReminderOf(content: string, model: string): boolean {
  const reminder = parseRuntimeReminder(content);
  return reminder?.kind === "model" && withoutExtendedWindow(reminder.modelId) === withoutExtendedWindow(model);
}
