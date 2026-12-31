import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { RuntimePlatform } from "./bash-script.js";
import { SEARCH_CPU_LIMIT_SECONDS, SHELL_SEARCH_PROGRAMS, SHELL_SEARCH_RULES, type ShellSearchProgram } from "../search/search-rules.js";
import { TOOL_RESULT_MAX_BYTES } from "../results/truncation.js";
import type { RuntimeTool } from "../types.js";

const SHELL_OUTPUT_GUIDANCE = "Preserve live command output: the runtime captures stdout and stderr. Never redirect, suppress, filter, or capture diagnostic output with `>`, `>>`, `2>`, `2>&1`, `&>`, `/dev/null`, or log-filtering pipes. Redirect stdout only when stdout is the requested file artifact. Read the output of a command in managed execution with process read_output or its completion notification.";
/** The one exception to the output rule, where the shell offers watches:
 *  a watch's output is its events, so its filter is part of the command. */
const WATCH_OUTPUT_EXCEPTION = "A watch is the exception: its redirects and filtering pipes choose its events, so use them there.";

const mutationGuidance = (recordedLike: string, has: CapabilityCheck): string => {
  const scripts = has("write") ? " Create files to run, such as scratch scripts, with the write tool; bash only runs them." : "";
  return `Git commands that change the repository are refused inside mutates: true; run them as a separate call without mutates. Commands that only read Git, including scripts that only read Git, are allowed. Set mutates: true only when the command's purpose is to change the project files you are working on, so that its changes are recorded like ${recordedLike}. Examples: heredoc and cat > writes, sed -i, Python or Bun scripts that rewrite files, formatters, code generators, and plain mv and rm. Leave it unset when the writes are side effects of running something: installing dependencies or binaries, builds, tests, caches, and servers. Write this field right after summary, before command. Use relative project paths: the command runs in a private copy, and only its changes to file contents land when it exits. Processes it starts can end when it exits, so start servers and watchers in a separate call without mutates.${scripts}`;
};

const timeoutGuidance = (background: boolean): string => `Optional hard deadline in seconds, at most 3600. Set it only when the command must stop by then. ${background ? "It also binds a background command, stays active after a transfer to managed execution, and ends the process group." : "It stays active after a transfer to managed execution and ends the process group."}`;

/** What a shell call is for, in the agent's own words (PI-AGENT-158). It is the
 *  first field and the schema lists it as required, so a model writes it before
 *  the command and a row can show it while the command streams; execution
 *  accepts a call without it (ARCH-TOOLS-063). */
const SUMMARY_GUIDANCE = "Say first what this command is for, in a short phrase of at most 8 words that starts with a verb, such as \"Check CI status for PR 5576\" or \"Run the unit tests for the parser\". The person sees this phrase in place of the command. Required.";

/** What a watch is and the rules for writing its command (PI-AGENT-136), on the one field that starts one. The
 *  person sees a watch by its summary (PI-AGENT-159). Few shell calls start a watch and every request carries this
 *  text, so it holds only what an agent must know before the call; the result that starts a watch states what
 *  matters once it runs (`WATCH_RUNNING_RULES`). Copied from the upstream monitor description and changed only as
 *  `watch-upstream-ledger.json` records; credited in THIRD-PARTY-NOTICES.md and checked by `watch-upstream-drift.test.ts`. */
const WATCH_GUIDANCE = [
  "Start a background watch that streams events from a long-running script. Each line of stdout and stderr is an event - you keep working and notifications arrive in the chat. Events arrive on their own schedule and are not replies from the user. Exit ends the watch.",
  "",
  "Pick by how many notifications you need:",
  "- **One** (\"tell me when the server is ready / the build finishes\") \u2192 use `bash` with `background: true` without `watch` and a command that exits when the condition is true, e.g. `until grep -q \"Ready in\" dev.log; do sleep 0.5; done`. You get a single completion notification when it exits.",
  "- **One per occurrence, until the watch expires (start it again to continue)** (\"tell me every time an ERROR line appears\") \u2192 `bash` with `watch: true` and an unbounded command (`tail -f`, `inotifywait -m`, `while true`).",
  "- **One per occurrence, until a known end** (\"emit each CI step result, stop when the run completes\") \u2192 `bash` with `watch: true` and a command that emits lines and then exits.",
  "",
  "  # Each matching log line is an event",
  "  tail -f /var/log/app.log | grep --line-buffered \"ERROR\"",
  "",
  "  # Poll GitHub for new PR comments and emit one line per new comment",
  "  last=$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "  while true; do",
  "    now=$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "    gh api \"repos/owner/repo/issues/123/comments?since=$last\" --jq '.[] | \"\\(.user.login): \\(.body)\"'",
  "    last=$now; sleep 30",
  "  done",
  "",
  "**Script quality:**",
  "- Every pipe stage must flush per line or matches sit in its buffer unseen: `grep` needs `--line-buffered`, `awk` needs `fflush()`. `head` cannot flush at all - `| head -N` delivers nothing until N matches accumulate, then ends the stream.",
  "- In poll loops, handle transient failures (`curl ... || true`) - one failed request shouldn't kill the watch.",
  "- Poll intervals: 30s+ for remote APIs (rate limits), 0.5-1s for local checks.",
  "- Write a specific `summary` of what the watch follows - it appears in every notification (\"Follow errors in deploy.log\" not \"Watch logs\").",
  "- Stderr also triggers notifications: redirect an unneeded stream to a file (e.g. `2>stderr.log`) so it does not reach you, or merge stderr into a filter with `2>&1` (e.g. `python train.py 2>&1 | grep --line-buffered ...`) so its failures are filtered too.",
  "",
  "**Coverage - silence is not success.** When watching a job or process for an outcome, your filter must match every terminal state, not just the happy path. A watch that greps only for the success marker stays silent through a crashloop, a hung process, or an unexpected exit - and silence looks identical to \"still running.\" Before starting, ask: *if this process crashed right now, would my filter emit anything?* If not, widen it.",
  "",
  "  # Wrong - silent on crash, hang, or any non-success exit",
  "  tail -f run.log | grep --line-buffered \"elapsed_steps=\"",
  "",
  "  # Right - one alternation covering progress + the failure signatures you'd act on",
  "  tail -f run.log | grep -E --line-buffered \"elapsed_steps=|Traceback|Error|FAILED|assert|Killed|OOM\"",
  "",
  "**Output volume**: Every output line is a conversation message, so the filter should be selective - but selective means \"the lines you'd act on,\" not \"only good news.\" Never pipe raw logs; filter to exactly the success and failure signals you care about. Watches that produce too many events are automatically stopped; restart with a tighter filter if this happens.",
  "",
  "Every watch expires after `timeout` (default 300 seconds, at most 3600 seconds): it is stopped and you get one notice with the event count. Start it again if you still need the watch; for a long watch (PR monitoring, log tails) set `timeout` to the maximum and start it again on each expiry, and widen the filter if an expiry with no events was unexpected.",
].join("\n");

/** The fields of a bash schema after `mutates`, in order. Timeout and
 *  persistence rules live on their fields. */
const commandProperties = (background: boolean, persistence: boolean, mutatingDeclaration: boolean) => ({
  command: { type: "string" },
  needs_this_computer: { type: "boolean" },
  input_files: { type: "array", items: { type: "string" } },
  output_files: { type: "array", items: { type: "string" } },
  cwd: { type: "string", description: "Default: project root." },
  timeout: { type: "number", description: timeoutGuidance(background) },
  ...(background ? { background: { type: "boolean", description: "Run the command as a managed background process." } } : {}),
  ...(background ? { watch: { type: "boolean", description: WATCH_GUIDANCE } } : {}),
  ...(persistence ? { persist_after_exit: { type: "boolean", description: `Let this background command outlive the runtime, such as a server that must keep running after you stop waiting. The runtime can inspect and stop it only until it exits. Requires background=true; cannot be combined with timeout${mutatingDeclaration ? " or mutates" : ""}.` } } : {}),
  raw_output: { type: "boolean", description: `Skip output compression for this call. Without it, a long bun test run drops passing-test lines, and other output over about 28,000 bytes keeps its head, its tail, and its error and warning lines. The result marks each cut and names the file with the full output. The limit of ${TOOL_RESULT_MAX_BYTES.toLocaleString("en-US")} bytes for one result still applies. Prefer streaming and chunked processing over loading everything into memory.` },
});

const headStart = (platform: RuntimePlatform) => `Execute a shell command in a fresh process: environment variables, the working directory, and shell state do not persist between calls. Commands run in ${platform === "win32" ? "PowerShell" : "bash"}. Set the working directory with cwd, not cd. Quote paths that contain spaces or special characters. Chain dependent commands with && or ; in one call`;
const headEnd = (background: boolean) => `. A command that reads typed input, such as a password or a confirmation prompt, or a login that asks for a code at the prompt, belongs to the person: ${background ? "never start it in the background, and ask" : "ask"} the person to run it. A login that only waits for a browser, such as \`aws sso login\` or another SSO or device-code flow, reads no typed input: run it yourself in the foreground, and first tell the person to complete it in the browser.`;
// The commands that a person runs at the prompt or in a browser have no reader in an unattended chat.
const head = (platform: RuntimePlatform, background: boolean, unattendedChat: boolean) => `${headStart(platform)}${unattendedChat ? "." : headEnd(background)}`;
const STOP_BY_ID = "Stop a process by its process-tool id or exact PID, never by a name pattern.";
/** How long a finite foreground command stays in its tool call, as every shell text that the model reads states it.
 *  A timeout does not keep a command in its call past the runtime cap. Detach is a client control, which an
 *  unattended chat has no person to select (PI-AGENT-121). */
export const foregroundCommandLifetime = (unattendedChat: boolean): string => unattendedChat
  ? "A foreground command moves to managed execution when it reaches the runtime cap; wait for it with the process tool."
  : "A foreground command moves to managed execution when you select Detach or it reaches the runtime cap; wait for it with the process tool.";
/** What the runtime does with the processes a command leaves behind (PI-AGENT-170). It names no way to outlive the
 *  runtime: only the persist_after_exit field does, where the policy allows it. */
const leftoverProcesses = (platform: RuntimePlatform): string => `When a command exits, the runtime stops the processes it left running in its ${platform === "win32" ? "job" : "process group"}, and its result names them.`;
const backgroundGuidance = (unattendedChat: boolean, platform: RuntimePlatform): string => `Set background: true for a long command when you can do other work while it runs, or for a server; never use shell-level &, nohup, or disown. ${leftoverProcesses(platform)} A background command keeps the session working until it ends or is stopped, so stop a server that you no longer need. A managed background command ends when its runtime exits. ${foregroundCommandLifetime(unattendedChat)} Wait for a background command the same way. ${STOP_BY_ID}`;
const foregroundOnly = (unattendedChat: boolean, platform: RuntimePlatform): string => `Never use shell-level &, nohup, or disown. ${leftoverProcesses(platform)} ${foregroundCommandLifetime(unattendedChat)} ${STOP_BY_ID}`;
const VENV = "A Python virtualenv activation does not persist: call venv/bin/python directly.";
const SCRATCH = "Scratch scripts are a normal way to work. `bun` is always on PATH.";
const listed = (programs: readonly ShellSearchProgram[]): string => new Intl.ListFormat("en", { type: "conjunction" }).format(programs);
/** The search rules of the shell route (ARCH-TOOLS-052, PI-AGENT-053). */
const SEARCH = `On macOS and Linux, ${listed(SHELL_SEARCH_PROGRAMS)} stop after ${SEARCH_CPU_LIMIT_SECONDS}s of processing time with exit status 2 and advice to narrow the search, except ${listed(SHELL_SEARCH_PROGRAMS.filter((program) => SHELL_SEARCH_RULES[program].cpuLimitExemptWith.length > 0))} calls that run a command for each result. They skip artifact and ignored directories unless a path names one, but ${listed(SHELL_SEARCH_PROGRAMS.filter((program) => !SHELL_SEARCH_RULES[program].prunes))} skips nothing.`;
const WINDOWS_SEARCH = "On Windows, search file contents with the search tool, not with Get-ChildItem -Recurse piped to Select-String.";
const WRITE_ROOTS = "Keep writes inside the project, Flywheel's own folders, and registered worktrees, but never in the data of another project; the shell refuses the writes elsewhere that it recognizes.";
/** The file edit tool a request offers: `edit` for most models, `apply_patch`
 *  for the models whose contract is the freeform patch envelope. */
export type FileEditToolName = "edit" | "apply_patch";

/** The `mutates` field is the one home of the mutation rule (ARCH-CONTEXT-035). It names the edit tool the request
 *  actually offers: a model told to use "edit" when its tool is apply_patch looks for a tool that is not there and
 *  concludes it cannot edit files at all. It names only the file tools that the tree advertises. */
function mutatesDescription(fileEditTool: FileEditToolName, has: CapabilityCheck): string {
  const tools = [...(has("edit") ? [fileEditTool] : []), ...(has("write") ? ["write"] : [])];
  const recordedLike = tools.length === 0 ? "a file edit" : `changes from the ${tools.join(" and ")} tool${tools.length > 1 ? "s" : ""}`;
  return mutationGuidance(recordedLike, has);
}

/** The rule a read-only agent's task text states. The shell tools themselves
 *  read the same for every agent, so a read-only child shares their bytes in
 *  the prompt cache; execution enforces the rule. */
export const READ_ONLY_SHELL_GUIDANCE = "This agent is read-only: write only in its scratchpad or to device sinks. The shell refuses other writes and deletes that it recognizes.";

/** What one agent's shell offers. Every agent of a chat tree gets the same
 *  surface, because its shared engine host fixes the tool bytes at launch
 *  (ARCH-CONTEXT-018), so no field depends on the agent's persona or its own
 *  live selection. */
export interface BashSurfaceOptions {
  readonly fileEditTool?: FileEditToolName;
  /** False in a headless runtime: the schema has no `mutates` field and the
   *  description says nothing about mutating commands (PI-AGENT-119). */
  readonly mutatingDeclaration?: boolean;
  /** False when the person turned the shell write guard off: the description
   *  does not tell the agent about write roots (PI-AGENT-068). */
  readonly writeGuard?: boolean;
  /** False when the tree's capture holds no background shell contribution:
   *  the schema has no `background` or `persist_after_exit` field and the
   *  description says nothing about background launches. */
  readonly background?: boolean;
  /** False when the tree's captured policy disallows persistent processes:
   *  the schema has no `persist_after_exit` field (ARCH-TOOLS-034). */
  readonly persistence?: boolean;
  /** The tree check that decides which other tools the text names
   *  (ARCH-CONTEXT-033). Absent: every tool. */
  readonly has?: CapabilityCheck;
  /** True in an unattended chat, which no person reads (PI-AGENT-121): the description leaves out the commands that
   *  a person runs and the Detach control. */
  readonly unattendedChat?: boolean;
  /** The platform that runs the commands. It names the one shell and the search rules of that platform; every
   *  agent of a tree shares one host, so the bytes stay identical across the tree (ARCH-CONTEXT-018). */
  readonly platform?: RuntimePlatform;
}

const EVERY_CAPABILITY: CapabilityCheck = () => true;

/** Flywheel's file-work policy: the shell and the file tools are equal routes, and the file tools are the safer one
 *  for an edit that the shell does badly. Undefined when the request has neither file-changing tool. */
function fileWorkGuidance(fileEditTool: FileEditToolName, has: CapabilityCheck): string | undefined {
  const tools = [...(has("edit") ? [fileEditTool] : []), ...(has("write") ? ["write"] : [])].map((tool) => `\`${tool}\``);
  if (tools.length === 0) return undefined;
  return `For reading, searching, and changing files, the shell and the file tools are equal routes. Use the simpler one. Use ${tools.join(" or ")} when a shell edit is fragile: an exact or multi-line replacement, text that needs heavy quoting, or \`sed\` options that behave differently on macOS and Linux.`;
}

/** The shell tool's description carries the mechanics of running a command
 *  that no single field owns. `summary` leads the schema, so a row shows what
 *  the command is for before its command streams (ARCH-TOOLS-063). `mutates`
 *  follows it, so a call that mutates declares it before its command streams,
 *  and its row shows as an edit from the first bytes. A read-only agent sees `mutates`, and an agent
 *  whose own selection lacks what the tree advertises sees its fields;
 *  execution refuses each input the agent cannot use. The system prompt keeps only the
 *  output-preservation rule, which is a behavior contract rather than a
 *  description of the tool. */
export function bashToolSurface({ fileEditTool = "edit", mutatingDeclaration = true, writeGuard = true, background = true, persistence = true, has = EVERY_CAPABILITY, unattendedChat = false, platform = process.platform }: BashSurfaceOptions = {}): Pick<RuntimeTool, "description" | "promptGuidelines" | "inputSchema" | "inputValidationSchema"> {
  const persists = background && persistence;
  const fields = commandProperties(background, persists, mutatingDeclaration);
  const declared = mutatingDeclaration ? { mutates: { type: "boolean", description: mutatesDescription(fileEditTool, has) }, ...fields } : fields;
  const searchRules = platform !== "win32" ? [SEARCH] : has("search") ? [WINDOWS_SEARCH] : [];
  return {
    description: [head(platform, background, unattendedChat), background ? backgroundGuidance(unattendedChat, platform) : foregroundOnly(unattendedChat, platform), VENV, SCRATCH, ...(writeGuard ? [WRITE_ROOTS] : []), ...searchRules].join(" "),
    promptGuidelines: [background ? `${SHELL_OUTPUT_GUIDANCE} ${WATCH_OUTPUT_EXCEPTION}` : SHELL_OUTPUT_GUIDANCE, ...[fileWorkGuidance(fileEditTool, has)].filter((line) => line !== undefined)],
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string", description: SUMMARY_GUIDANCE }, ...declared },
      required: ["summary", "command"],
    },
    // A missing, empty, or malformed summary never refuses a call: a refusal
    // made a model resend the call and drop the watch it meant (PI-AGENT-158).
    inputValidationSchema: {
      type: "object",
      properties: { summary: {}, ...declared },
      required: ["command"],
    },
  };
}

