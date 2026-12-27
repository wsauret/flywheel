import type { MutationEvidence } from "../../../../../infra/substrate/file-mutations/mutation-evidence.js";
import type { NotAppliedFilesSummary } from "../../../../../infra/substrate/file-mutations/not-applied-files.js";
import type { CommandHandoverHost, CommandWaiters } from "../../../background-execution/command-handover.js";
import type { ForegroundBashHold } from "../../../../session/control/background-work/foreground-bash-hold.js";
import type { ForegroundView, ServerLaunch } from "./bash-output-tail.js";
import type { PrivateCopyPool } from "../private-copy/bash-private-copy-pool.js";
import type { CreatedWorktrees } from "../git/created-worktrees.js";
import type { RuntimePlatform } from "../bash-script.js";
import type { ShellStatusSource } from "../policy/bash-status-source.js";
import type { ShellEnvironment } from "../shell-environment.js";
import type { BashOperations, ToolContext, ToolResult } from "../../types.js";

export type OwnedSpawn = NonNullable<ToolContext["spawnOwned"]>;

/** The output of one settled command and what its agent looks for in it. Every text is secret-masked. */
interface LineRankRequest {
  readonly command: string;
  /** What the command is for, in its agent's words; absent when the call states none. */
  readonly summary?: string;
  readonly lines: readonly string[];
  /** The conversation that the command belongs to, for a service that groups requests by it. */
  readonly sessionKey: string;
  /** Ends the ranking with the turn. */
  readonly signal?: AbortSignal;
}

/** Scores each line of one command's output, higher for a better match, or answers undefined when it has no scores
 *  (ARCH-TOOLS-072). It answers within a few seconds and never rejects, because the command's result waits for it. */
export type LineRanker = (request: LineRankRequest) => Promise<readonly number[] | undefined>;

/** Whether the tool call holds the command until it settles, the person or
 *  a planned replacement moves it to the background, the runtime cap passes,
 *  or the turn aborts. A command that is not held transfers at launch. */
type ShellCommandHold =
  | { foreground: false }
  | {
      foreground: true;
      /** The call's hold with the session authority, which the caller
       *  registered and ends when the call returns. Absent for a call without
       *  an id, which nobody can detach: its command transfers at launch. */
      hold: ForegroundBashHold | undefined;
    };

export type ManagedShellExecutionOptions = ShellCommandHold & {
  command: string;
  /** A person's command must enter history before launch. Only the redacted
   *  description can reach the registry, including a replacement's copy. */
  personShell?: {
    readonly description: string;
    readonly record: () => Promise<void>;
    readonly failed: (processId: string) => void;
  };
  /** What the command is for, as its agent wrote it and normalized
   *  (PI-AGENT-158); absent when the call states none. */
  summary?: string;
  context: ToolContext;
  spawnOwned: OwnedSpawn;
  env: ShellEnvironment;
  operations: BashOperations;
  platform: RuntimePlatform;
  tempDir: string;
  executionOutputThrottleMs: number;
  /** Present for a command that runs in a private project copy. */
  privateCopy?: PrivateCopy;
  /** The runtime cap after which a held command transfers to the session
   *  registry. Absent when the command's own deadline is inside the hold
   *  window: the command then holds until it settles or its deadline ends it. */
  totalYieldMs?: number;
  rawOutput: boolean;
  /** Chooses the kept lines of long foreground output. Absent for output that
   *  no agent reads: a person's command and a script's nested call. */
  rankLines?: LineRanker;
  timeoutSec?: number;
  /** The background command is a watch: each complete line of its log
   *  reaches the agent as an event while it runs (ARCH-TOOLS-059). */
  watch?: true;
  /** How the agent can keep a server running: the reply of a background
   *  launch names persist_after_exit when it is `persistent`, and the result
   *  of a command whose exit stopped processes names it (PI-AGENT-170).
   *  Absent for a person's command, whose end no agent reads. */
  serverLaunch?: ServerLaunch;
  /** The command runs on a cloud machine, where it continues when the runtime of the project's computer ends
   *  (ARCH-TOOLS-095). The reply of a background launch says so. */
  outlivesRuntime?: true;
  /** Which programs set the exit status, from the policy's parse of the
   *  command. Absent when that parse is not at hand. */
  statusSource?: ShellStatusSource | undefined;
  /** How long settlement waits after the exit for the parent-side stderr to end. */
  postExitDrainGraceMs?: number;
  /** Called once when the launched process exits, in the foreground or in
   *  the background, before a foreground result exists. */
  onExited?: () => void;
  onForegroundSettled?: (settled: { readonly foreground: ForegroundView; readonly executionOutputTail: string }) => void;
};

/** How a command that ran in a private project copy ended. */
export interface ProjectMutationSettlement {
  /** Aborts when a person, an agent, or runtime teardown ends the command. An abort before the landing discards every
   *  change, and one during the landing stops it before the next file and keeps the files that already landed. */
  readonly signal: AbortSignal;
  /** The command's settled output, where a write the mutation guard denied shows; empty when none was captured. */
  readonly output: string;
}

/** What landing one private copy did. `report` is model-facing text the runner appends to the command's result. */
export interface ProjectMutationLanding {
  readonly report: string;
  /** File transfer failed even if the program exited successfully. Preserve the program's exit code. */
  readonly failed?: true;
  /** Recovery and verification failures remain visible beside retained diffs. */
  readonly retainReport?: true;
  /** The files that landed, absent when none did. */
  readonly mutationEvidence?: MutationEvidence;
  /** The bounded notice sample, removed once from display output when the view renders it. */
  readonly notAppliedSummary?: NotAppliedFilesSummary;
}

/** Lands a private copy after its command exits. A shell runner calls it exactly once per launched command. */
type LandProjectMutation = (settlement: ProjectMutationSettlement) => Promise<ProjectMutationLanding>;

/** The private project copy one command runs in, and the step that lands it. */
export interface PrivateCopy {
  /** The directory that holds everything the copy owns, the command's changes
   *  and the copy's record among them, from which a later build that adopts
   *  the command lands the copy. */
  readonly home: string;
  /** Called once after the command exits and before its result or completion exists. */
  readonly land: LandProjectMutation;
  /** Keeps the copy out of its session's pool from now on, for a copy whose
   *  home a handover row names: a later build can land the copy from that
   *  home, so the landing here deletes it. Absent for a copy a previous build
   *  handed over, which no pool holds. */
  readonly withhold?: () => void;
}

export interface ShellRuntimeClient {
  /** Reads this owner's unfinished shell calls and managed shell processes, including stopping processes. */
  hasActiveCommands(): boolean;
  /** Runs one command as a managed process of this owner's registry. */
  run(options: ManagedShellExecutionOptions): Promise<ToolResult>;
  /** The idle private copies this session's mutating commands reuse. */
  readonly privateCopies: PrivateCopyPool;
  /** The worktrees this host's commands created, which the turn-end and handoff reminder reads. */
  readonly worktrees: CreatedWorktrees;
}

export interface ShellRuntime {
  readonly client: ShellRuntimeClient;
  /** Hands every running managed command to the next build, for a host that
   *  closes for a planned replacement. Runs before the registry ends what
   *  remains. A command that ends first goes to the saved work that `waiterOf` names. */
  handOver(host: CommandHandoverHost, waiterOf: CommandWaiters): Promise<void>;
  /** Adopts every command a previous build handed to the host's
   *  conversation that the host does not hold yet, from the executor's
   *  keeper where it holds one, and answers how many rows it left for a
   *  later attempt. The end of a command that ended while no host held it goes
   *  to the saved work that `waiterOf` names. `quiet` marks a repeated attempt,
   *  which reports only at debug. */
  adopt(host: CommandHandoverHost, waiterOf: CommandWaiters, quiet?: boolean): Promise<number>;
  close(): Promise<void>;
}
