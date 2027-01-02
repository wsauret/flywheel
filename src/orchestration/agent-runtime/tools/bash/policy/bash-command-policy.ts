import type { Node, Tree } from "web-tree-sitter";
import { bashCommandNodes, loadBashParser } from "./bash-parser.js";
import { extractShellCommand, gitSubcommand, gitSubcommandIndex, type ParsedCommand } from "./bash-command-parts.js";
import { shellStatusSource, type ShellStatusSource } from "./bash-status-source.js";
import { type CommandPlacement, scopeAdmission, shellWriteViolation, type WriteRefusal, type WriteScope, type WriteViolation } from "./bash-write-targets.js";
import { resolveShellWrappers } from "./bash-write-wrappers.js";
import type { CapabilityCheck } from "../../../../../infra/definitions/capability-text.js";
import { DebugLog } from "../../../../../infra/diagnostics/debug-log.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { coalesceRepeats } from "../../../../../infra/diagnostics/repeat-coalescer.js";

interface NumberByUnit {
  [unit: string]: number;
}

const PLAIN_BUN_RUN_PACKAGE_SCRIPT = /^\s*bun\s+run\s+([A-Za-z0-9:_-]+)(?:\s+[A-Za-z0-9_./:@=,+%-]+)*\s*$/;


interface InteractiveRule {
  matches: (cmd: ParsedCommand) => boolean;
  fallbackPattern: RegExp;
  /** The alternative to name, from the tools that the calling agent holds. */
  guidance: (has: CapabilityCheck) => string;
}

const EVERY_CAPABILITY: CapabilityCheck = () => true;

function editorGuidance(has: CapabilityCheck): string {
  const tools = [...(has("edit") ? ["the file edit tool for existing files"] : []), ...(has("write") ? ["`write` for new files"] : [])];
  return tools.length > 0 ? `editors can't run interactively - use ${tools.join(", ")}` : "editors can't run interactively - use a non-interactive command";
}

/** Short and long Vim options whose value is the next argument (or, for a short option, the rest of its
 *  cluster). A value such as the `-es` of `vim -u -es file` is not a flag. */
const VIM_VALUE_FLAGS = new Set(["c", "S", "u", "U", "i", "T", "w", "W", "t", "q"]);
const VIM_VALUE_OPTIONS = new Set(["--cmd", "--startuptime", "--servername", "--listen"]);

/** Vim and Neovim also run without a terminal: silent Ex mode (`-es`, or `-e` or `-E` with `-s`; without
 *  `-e`, `-s` reads normal-mode keys and still needs one), `--version`, `--help`, and `nvim --headless`.
 *  Only real flags count: option values and the file names after `--` do not. */
function vimRunsWithoutTerminal(name: string, args: readonly string[]): boolean {
  if (name !== "vim" && name !== "nvim") return false;
  let shortFlags = "";
  const longFlags: string[] = [];
  let valueNext = false;
  for (const arg of args) {
    if (valueNext) {
      valueNext = false;
      continue;
    }
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      longFlags.push(arg);
      valueNext = VIM_VALUE_OPTIONS.has(arg);
    } else if (/^-[A-Za-z]+$/.test(arg)) {
      const letters = arg.slice(1);
      const valueAt = [...letters].findIndex((letter) => VIM_VALUE_FLAGS.has(letter));
      shortFlags += valueAt < 0 ? letters : letters.slice(0, valueAt);
      valueNext = valueAt === letters.length - 1;
    }
  }
  const silentEx = /[eE]/.test(shortFlags) && shortFlags.includes("s");
  return silentEx || shortFlags.includes("h") || longFlags.some((flag) => ["--version", "--help"].includes(flag) || (name === "nvim" && flag === "--headless"));
}

const INTERACTIVE_RULES: readonly InteractiveRule[] = [
  {
    matches: (cmd) => new Set(["vim", "nvim", "nano", "emacs", "pico"]).has(cmd.name) && !vimRunsWithoutTerminal(cmd.name, cmd.args),
    // Text cannot pair flags or see quotes and separators reliably, so the fallback lets vim or nvim run when
    // a flag that can select a mode without a terminal appears anywhere after it. It runs a superset of what
    // the parsed rule runs.
    fallbackPattern: /(?:^|[;&|(\n])\s*(?:nano|emacs|pico|n?vim(?![\s\S]*\s['"]?(?:-[A-Za-z]*[eEsh]|--(?:version|help|headless))))(?:\s|$|[;&|)])/,
    guidance: editorGuidance,
  },
  {
    matches: (cmd) => new Set(["less", "more", "most"]).has(cmd.name),
    fallbackPattern: /(?:^|[;&|(\n])\s*(?:less|more|most)(?:\s|$|[;&|)])/,
    guidance: (has) => has("read") ? "print the file with `cat` or `sed -n`, or use the read tool" : "print the file with `cat` or `sed -n`",
  },
  {
    matches: (cmd) => new Set(["top", "htop", "btop", "atop"]).has(cmd.name),
    fallbackPattern: /(?:^|[;&|(\n])\s*(?:top|htop|btop|atop)(?:\s|$|[;&|)])/,
    guidance: () => "use `ps aux` or `ps -eo ...` for a one-shot process snapshot",
  },
  {
    matches: (cmd) => cmd.name === "man" && cmd.args.length > 0,
    fallbackPattern: /(?:^|[;&|(\n])\s*man\s+\S+/,
    guidance: () => "use `--help` on the command or read the manpage source if needed",
  },
  {
    matches: (cmd) => new Set(["python", "python2", "python3", "ipython", "node", "ruby", "irb", "php", "lua"]).has(cmd.name)
      && !cmd.hasHeredocRedirect
      && (cmd.args.length === 0 || (cmd.args.length === 1 && cmd.args[0] === "-i")),
    fallbackPattern: /^\s*(?:python3?|ipython|node|ruby|irb|php|lua)(?:\s+-i)?\s*$/,
    guidance: () => "pass `-c 'code'` (or `-e`) to run inline, or write a script file and execute it",
  },
  {
    matches: (cmd) => cmd.name === "telnet" || cmd.name === "ftp",
    fallbackPattern: /(?:^|[;&|(\n])\s*(?:telnet|ftp)(?:\s|$|[;&|)])/,
    guidance: () => "use non-interactive alternatives: `curl`, `wget`, `ncat --exec`",
  },
  {
    matches: (cmd) => cmd.name === "nc" && cmd.args.includes("-l"),
    fallbackPattern: /(?:^|[;&|(\n])\s*nc\s+[^;&|\n]*-l(?:\s|$)/,
    guidance: () => "use non-interactive alternatives: `curl`, `wget`, `ncat --exec`",
  },
];

function interactiveBlock(command: string, guidance: string): BashInterception {
  return {
    message: `Interactive command detected (\`${command}\`) which would hang waiting for a TTY. ${guidance}.`,
  };
}

// Unconditionally blocked commands: no dedicated-tool substitute, the
// operation itself is disallowed. A tree can hold uncommitted work of the
// person or of a sibling agent, and every worktree of a repository shares
// one stash list, so a command that discards or hides uncommitted state
// (stash, hard reset, forced clean) can lose work that the agent does not own.
// Long sleeps are blocked too: a sleep is a permanent guess - too long
// wastes wall-clock after the awaited work finishes, too short burns a
// model turn just to sleep again - while background completion
// notifications wake the agent exactly when the work is done.
interface ForbiddenRule {
  matches: (cmd: ParsedCommand) => boolean;
  // Coarse fallback for the parser-unavailable path. May false-positive
  // (e.g. a commit message mentioning the command); acceptable on that
  // rare degraded path - policy beats letting the command through.
  fallbackPattern: RegExp;
  message: string;
}

// The `git stash` subcommands that only report state. Every other one changes
// the stash list, and a bare `git stash` pushes. The text fallback cannot tell
// them apart and blocks all.
const READ_ONLY_STASH_ACTIONS = new Set(["list", "show"]);

/** `git stash` with an action that changes the stash list: `git stash`, `git stash pop`. */
function changesStash(args: readonly string[]): boolean {
  const index = gitSubcommandIndex(args);
  return args[index] === "stash" && !READ_ONLY_STASH_ACTIONS.has(args[index + 1] ?? "");
}

// A short-flag cluster containing the force flag: -f, -fd, -dfx, ...
/** `git push <remote> <object-id>:<ref>`: a push whose source is a raw commit
 *  id, not a branch. Only a commit built outside the checkout's branch needs
 *  one, and such a commit can carry stale copies of files over newer remote
 *  work. Git accepts an id abbreviated to four characters. A branch whose
 *  name is all hexadecimal reads the same, and pushes as `refs/heads/<name>`. */
function pushesObjectId(args: readonly string[]): boolean {
  const index = gitSubcommandIndex(args)
  if (args[index] !== "push") return false
  return args.slice(index + 1).filter((arg) => !arg.startsWith("-")).slice(1).some((refspec) => OBJECT_ID_REFSPEC.test(refspec))
}

const OBJECT_ID_REFSPEC = /^\+?[0-9a-f]{4,40}:/i

function hasForceFlag(args: readonly string[]): boolean {
  return args.some((a) => a === "--force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(a));
}

const MAX_SLEEP_SECONDS = 30;

// GNU sleep accepts s/m/h/d suffixes and sums multiple arguments; macOS
// accepts plain (possibly fractional) seconds. Non-numeric args parse as 0.
const SLEEP_UNIT_SECONDS: NumberByUnit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

function sleepSeconds(args: readonly string[]): number {
  let total = 0;
  for (const arg of args) {
    const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg);
    if (!match) continue;
    const [, value = "0", unit = ""] = match;
    total += Number(value) * (SLEEP_UNIT_SECONDS[unit] ?? 1);
  }
  return total;
}

// These rules protect uncommitted work, so every shell tool answers to
// them, whatever its contract.
const TREE_SAFETY_RULES: readonly ForbiddenRule[] = [
  {
    matches: (c) => c.name === "git" && changesStash(c.args),
    fallbackPattern: /\bgit\b[^;|&\n]*\bstash\b/,
    message:
      "Command blocked: `git stash` is disallowed; only `git stash list` and `git stash show` run. Every worktree of the repository shares one stash list, and a stash hides changes that are not yours. Leave other changes in place; to save your own work, commit it instead.",
  },
  {
    matches: (c) => c.name === "git" && gitSubcommand(c.args) === "reset" && c.args.includes("--hard"),
    fallbackPattern: /\bgit\b[^;|&\n]*\breset\b[^;|&\n]*--hard/,
    message:
      "Command blocked: `git reset --hard` is disallowed. A hard reset wipes every uncommitted change in the directory, also those that are not yours. Revert your own files with a path-scoped `git restore <path>` instead.",
  },
  {
    matches: (c) => c.name === "git" && gitSubcommand(c.args) === "clean" && hasForceFlag(c.args),
    fallbackPattern: /\bgit\b[^;|&\n]*\bclean\b[^;|&\n]*(--force|\s-[A-Za-z]*f)/,
    message:
      "Command blocked: forced `git clean` is disallowed. It deletes every untracked file, also those that are not yours. Delete only the specific files you created, by path.",
  },
  {
    matches: (c) => c.name === "git" && pushesObjectId(c.args),
    fallbackPattern: /\bgit\b[^;|&\n]*\bpush\b[^;|&\n]*\s\+?[0-9a-f]{4,40}:/i,
    message:
      "Command blocked: pushing a raw commit id is disallowed; push the checked-out branch. A commit built outside the branch can carry stale copies of files over newer remote work. When the remote is ahead, merge its tip into HEAD, verify the files that the merge changed, and push `HEAD:<branch>`. A branch whose name is all hexadecimal pushes as `refs/heads/<name>:<ref>`.",
  },
];

// The sleep rule steers the bash tool toward its own background contract.
const SLEEP_RULE: ForbiddenRule = {
  matches: (c) => c.name === "sleep" && sleepSeconds(c.args) > MAX_SLEEP_SECONDS,
  fallbackPattern: /\bsleep\s+(?:3[1-9](?!\d)|[4-9]\d(?!\d)|\d{3,}|\d+(?:\.\d+)?[mhd]\b)/,
  message:
    "Command blocked: sleeping longer than 30s is disallowed, foreground or backgrounded. A sleep guesses how long to wait; wait on the event instead. To wait for work to finish, run that command itself in the foreground: it blocks until it exits or reaches the runtime cap, which moves it to managed execution, also when its timeout is longer; then wait for it with `process`. To wait for a condition, loop on a check with short sleeps, such as `until <check>; do sleep 5; done`, bounded by the timeout parameter. To wait for managed work, use `process` with `{ action: \"wait\" }` and a soft_timeout: its completion wakes you. Never use shell-level &, nohup, or disown.",
};

/** One simple command of a parsed shell command. */
interface ResolvedShellCommand {
  readonly nodeId: number;
  /** Each way that the write walk found for a Git command to run, such as one for each turn of a loop. None when the
   *  walk ended before the command. Absent when the walk did not run. */
  placements?: readonly CommandPlacement[];
  /** The command as written. */
  readonly written: ParsedCommand;
  /** The program that runs and its arguments once every supported wrapper is removed, or undefined when a
   *  wrapper cannot be resolved: an option the wrapper grammar does not know, or an `env -S` split string. */
  readonly effective: ParsedCommand | undefined;
  /** The literal words of a command that is a statement of its own in a list (no pipe, redirect, or
   *  substitution around it) and that needs no shell expansion, or undefined. */
  readonly literalWords: readonly string[] | undefined;
}

/** Every simple command of one parse, in source order, which every bash rule reads. */
export interface ResolvedShellCommands {
  readonly hasError: boolean;
  readonly dialect?: WriteScope["dialect"];
  readonly commands: readonly ResolvedShellCommand[];
  readonly statusSource: ShellStatusSource;
}

interface BashCommandInspection {
  readonly tree: Tree;
  readonly resolved: ResolvedShellCommands;
  close(): void;
}

const GLOB = /[*?[]/;

function literalWords(node: Node): string[] | undefined {
  if (node.parent?.type !== "program" && node.parent?.type !== "list") return undefined;
  const words: string[] = [];
  for (const child of node.children) {
    if (!child) return undefined;
    const part = child.type === "command_name" ? child.firstChild : child;
    if (!part) return undefined;
    if (part.type === "raw_string") words.push(part.text.slice(1, -1));
    else if (part.type === "string" && part.namedChildCount === 0) words.push(part.text.slice(1, -1).replace(/\\(["\\$`])/g, "$1"));
    else if ((part.type === "word" || part.type === "number") && !GLOB.test(part.text) && !part.text.startsWith("~")) words.push(part.text.replace(/\\(.)/g, "$1"));
    else return undefined;
  }
  return words;
}

function resolveShellCommand(node: Node, onProgram?: (name: string) => void): ResolvedShellCommand {
  const written = extractShellCommand(node);
  const resolution = resolveShellWrappers(written, "bash", undefined, onProgram);
  // Wrappers only remove leading words, so the effective arguments are a suffix of the written ones.
  const effective = resolution.kind === "command"
    ? { ...written, name: resolution.name, rawArgs: resolution.rawArgs, args: written.args.slice(written.args.length - resolution.rawArgs.length) }
    : undefined;
  return { nodeId: node.id, written, effective, literalWords: literalWords(node) };
}

const log = Log.create({ service: "bash-command-policy" });
const analysisFailures = coalesceRepeats<void>({
  windowMs: 60_000,
  first: (phase) => log.warn("bash command analysis unavailable; analysis-dependent checks skipped", { phase }),
  repeated: (phase, repeats) => log.warn("bash command analysis kept failing", { phase, repeats: repeats.count, windowMs: repeats.windowMs }),
});

/** Parses one command once and owns the tree until close. Callers must close the inspection.
 *  Awaits the shared parser load, so analysis never depends on warmup. Returns null when the
 *  parser cannot load, parsing yields no tree, or extraction throws; the failure is logged by
 *  phase only, never with command content. */
async function inspectBashCommand(command: string, onProgram?: (name: string) => void): Promise<BashCommandInspection | null> {
  let phase = "load";
  let tree: Tree | null = null;
  try {
    const parser = await loadBashParser();
    phase = "parse";
    tree = parser.parse(command);
    if (!tree) throw new Error("bash parse produced no tree");
    phase = "extract";
    const parsed = tree;
    const commands = bashCommandNodes(parsed.rootNode).map(node => resolveShellCommand(node, onProgram));
    const resolved = { hasError: parsed.rootNode.hasError, commands, statusSource: shellStatusSource(parsed.rootNode, commands.map(judged)) };
    return { tree: parsed, resolved, close: () => parsed.delete() };
  } catch {
    tree?.delete();
    analysisFailures.observe(phase, undefined);
    return null;
  }
}

/** Which programs set the exit status of a command that no policy parse of this process reached, such as one that a
 *  previous build launched. Undefined when analysis is unavailable. */
export async function readShellStatusSource(command: string): Promise<ShellStatusSource | undefined> {
  const inspection = await inspectBashCommand(command);
  inspection?.close();
  return inspection?.resolved.statusSource;
}

/** A refused command and the reason the agent reads. */
export interface BashInterception {
  readonly message: string;
}

export interface BashPolicyOptions {
  /** The agent check of the calling agent (ARCH-CONTEXT-033). Refusals name only the tools it holds. Absent:
   *  every term holds. */
  capabilities?: CapabilityCheck;
  /** Present at execution, after the tool resolves its per-call cwd, unless
   *  the person turned the write guard off for a writing agent. */
  scope?: WriteScope;
  /** Place commands even when write restrictions are off. */
  placement?: Pick<WriteScope, "cwd" | "env" | "dialect">;
  /** Content-free correlation for the one refusal diagnostic. */
  ids?: { readonly sessionId?: string; readonly toolUseId?: string; readonly modelRequestId?: string };
  /** Receives the resolved commands of a command that parsed, so the caller reads this one parse. */
  onResolved?: (resolved: ResolvedShellCommands) => void;
  /** Receives every executable name, including wrappers, in the same parse. */
  onProgram?: (name: string) => void;
}

/** The command that each rule judges: the program that runs, or the command as written when its wrappers cannot
 *  be resolved. */
function judged({ written, effective }: ResolvedShellCommand): ParsedCommand {
  return effective ?? written;
}

// Without parsed commands (analysis unavailable), the text patterns decide.
function treeSafetyBlock(command: string, commands: readonly ResolvedShellCommand[] | undefined): BashInterception | null {
  for (const rule of TREE_SAFETY_RULES) {
    if (commands ? commands.some((cmd) => rule.matches(judged(cmd))) : rule.fallbackPattern.test(command)) return { message: rule.message };
  }
  return null;
}

/** Where a refused target of a writing agent is, as the end of the sentence that names it. */
const refusedPlace = (refusal: WriteRefusal, { stateDir }: WriteScope): string => ({
  "outside": "which is outside the project, its registered worktrees, and Flywheel's own folders",
  "other-project": "which reaches the Flywheel data of another project",
  "former-data": `which reaches the former place of this project's Flywheel data; the data is now in \`${stateDir}\``,
})[refusal];

async function outsideWriteBlock(inspection: BashCommandInspection, options: BashPolicyOptions | undefined): Promise<BashInterception | null> {
  const placement = options?.scope ?? options?.placement;
  if (!placement) return null;
  try {
    const admission = options?.scope ? scopeAdmission(options.scope) : { ...placement, refusal: () => undefined };
    const placements = new Map<number, CommandPlacement[]>();
    const violation = await shellWriteViolation(inspection.tree.rootNode, admission, (id, found) => {
      placements.set(id, [...(placements.get(id) ?? []), found]);
    });
    for (const command of inspection.resolved.commands) {
      if (command.effective?.name === "git") command.placements = placements.get(command.nodeId) ?? [];
    }
    if (!options?.scope || !violation) return null;
    // A refused target that another working directory could also reach is as unknown as one that cannot be placed.
    const rule = violation.kind === "refused" && !violation.ambiguousCwd ? violation.refusal : "unplaceable";
    DebugLog.record({
      type: "agent.shell.write_refused",
      sessionId: options.ids?.sessionId,
      payload: { rule, effect: violation.effect, tool: "bash", toolUseId: options.ids?.toolUseId, modelRequestId: options.ids?.modelRequestId },
    });
    const persona = options.scope.readOnly ? " This agent is read-only." : "";
    return { message: rule === "unplaceable"
      ? `Command blocked because it is not a safe command.${persona} Flywheel cannot tell where this command writes (\`${violation.raw}\`). Write inside ${options.scope.readOnly ? "the scratchpad" : "the project or the scratchpad"}. Name the target as a literal path. Do not rephrase the command to reach the same target.`
      : `Command blocked because it is not a safe command.${persona} This command writes \`${violation.raw}\`, ${options.scope.readOnly ? "which is outside the scratchpad" : refusedPlace(rule, options.scope)}. Write inside ${options.scope.readOnly ? "the scratchpad" : "the project or the scratchpad"} instead. Do not rephrase the command to reach the same target.` };
  } catch {
    analysisFailures.observe("targets", undefined);
    return null;
  }
}

/** Applies the bash command policy. Analysis fails open: when the command cannot be parsed, only the
 *  text-pattern forbidden, sleep, and interactive checks apply, for every agent role. */
export async function interceptBashCommand(command: string, options?: BashPolicyOptions): Promise<BashInterception | null> {
  const inspection = await inspectBashCommand(command, options?.onProgram);
  if (!inspection) {
    const unsafe = treeSafetyBlock(command, undefined);
    if (unsafe) return unsafe;
    if (SLEEP_RULE.fallbackPattern.test(command)) return { message: SLEEP_RULE.message };
    if (isPlainBunRunPackageScript(command)) return null;
    for (const rule of INTERACTIVE_RULES) {
      const hit = command.match(rule.fallbackPattern);
      if (hit) return interactiveBlock(hit[0], rule.guidance(options?.capabilities ?? EVERY_CAPABILITY));
    }
    return null;
  }

  try {
    const commands = inspection.resolved.commands;
    const unsafe = treeSafetyBlock(command, commands);
    if (unsafe) return unsafe;
    if (commands.some((cmd) => SLEEP_RULE.matches(judged(cmd)))) return { message: SLEEP_RULE.message };
    for (const cmd of commands.map(judged)) {
      for (const rule of INTERACTIVE_RULES) {
        if (rule.matches(cmd)) return interactiveBlock([cmd.name, ...cmd.rawArgs].join(" "), rule.guidance(options?.capabilities ?? EVERY_CAPABILITY));
      }
    }
    return await outsideWriteBlock(inspection, options);
  } finally {
    inspection.close();
    options?.onResolved?.({ ...inspection.resolved, dialect: (options.scope ?? options.placement)?.dialect });
  }
}

/** The physical path of the first target of `command`, run from `cwd`, that
 *  `admits` refuses, or null. The kernel write analyzer places every target,
 *  so a module rule that protects paths supplies only its admission. Null also
 *  covers a target that cannot be placed, which the shell's own write rule
 *  refuses with its own message, and analysis that cannot load or complete:
 *  the rule fails open (ARCH-TOOLS-010), and that failure records once through
 *  the shared coalescer. Never throws. */
export async function refusedShellWrite(command: string, cwd: string, admits: (path: string) => boolean): Promise<string | null> {
  const violation = await judgeShellWrites(command, cwd, admits);
  return violation?.kind === "refused" ? violation.path : null;
}

/** The physical path of each target that `command`, run from `cwd`, writes. Analysis stops at a target that cannot be
 *  placed, so the targets after it are missing, and a failed analysis gives none. Never throws. */
export async function placedShellWrites(command: string, cwd: string): Promise<ReadonlySet<string>> {
  const targets = new Set<string>();
  await judgeShellWrites(command, cwd, (path) => { targets.add(path); return true; });
  return targets;
}

async function judgeShellWrites(command: string, cwd: string, admits: (path: string) => boolean): Promise<WriteViolation | null> {
  const inspection = await inspectBashCommand(command);
  if (!inspection) return null;
  try {
    return await shellWriteViolation(inspection.tree.rootNode, { cwd, env: process.env, dialect: process.platform === "win32" ? "powershell" : "bash", refusal: (path) => admits(path) ? undefined : "outside" });
  } catch {
    analysisFailures.observe("targets", undefined);
    return null;
  } finally {
    inspection.close();
  }
}

function isPlainBunRunPackageScript(command: string): boolean {
  const match = command.match(PLAIN_BUN_RUN_PACKAGE_SCRIPT);
  return match !== null && match[1] !== undefined;
}
