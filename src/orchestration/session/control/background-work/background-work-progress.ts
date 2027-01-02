import { intentLine } from "../../../../infra/substrate/output/control-characters.js";
import type { BackgroundWorkMeta } from "./background-work-types.js";

/** Work that can wake its owner, independent of its process-list presentation. */
export type WorkReference =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }
  | { readonly kind: "command"; readonly processId: string };

/** One piece of work that a run waits for, as a session list names it. `name` is
 *  what the work is for, as it was written for this work (`summary` of
 *  `BackgroundWorkMeta`), never an agent type or a command's text. It can be
 *  any text, so it takes the bound of a step (`intentLine`), and blank
 *  text gives no name. An agent names
 *  its session and a workflow its id, so a reader can join the live sessions
 *  that do the work. `interrupted` marks a child that a person interrupted:
 *  the run still waits for it, but it does not work until its Resume
 *  (PI-AGENT-025). */
export type AwaitedWorkItem =
  | { readonly kind: "agent"; readonly name?: string; readonly sessionId?: string; readonly interrupted?: true }
  | { readonly kind: "workflow"; readonly name?: string; readonly workflowId: string; readonly interrupted?: true }
  | { readonly kind: "command"; readonly name?: string }
  | { readonly kind: "reply" };

/** Whether the item is a subagent or a workflow that works now. */
export function isWorkingChild(item: AwaitedWorkItem): boolean {
  return (item.kind === "agent" || item.kind === "workflow") && item.interrupted === undefined;
}

interface AwaitedEntry {
  readonly meta: BackgroundWorkMeta;
  readonly wait: boolean;
  readonly startedAtMs: number;
}

/** Tells `tell` the awaited work of a registry, in the order it started, each time that list changes, and nothing while it stays the same. `interrupted` says which children a person interrupted. */
export function awaitedWorkPublisher<Entry extends AwaitedEntry>(tell: (work: readonly AwaitedWorkItem[]) => void, interrupted: (entry: Entry) => boolean): (awaited: readonly Entry[]) => void {
  let published = "[]";
  return (awaited) => {
    // An adopted command and a child that a person interrupted come after work that started later.
    const work = awaited.toSorted((a, b) => a.startedAtMs - b.startedAtMs).map((entry): AwaitedWorkItem => {
      const { meta, wait } = entry;
      if (wait) return { kind: "reply" };
      const name = intentLine(meta.summary ?? "");
      const named = name ? { name } : {};
      const held = interrupted(entry) ? { interrupted: true as const } : {};
      if (meta.type === "subagent") return { kind: "agent", ...named, ...(meta.roleSessionId === undefined ? {} : { sessionId: meta.roleSessionId }), ...held };
      if (meta.type === "workflow") return { kind: "workflow", ...named, workflowId: meta.id, ...held };
      return { kind: "command", ...named };
    });
    const key = JSON.stringify(work);
    if (key === published) return;
    published = key;
    tell(work);
  };
}

/** Live task counts and dependency changes of one agent run. */
export interface BackgroundWorkProgress {
  /** Subagent tasks still owned by the parent, including person-interrupted work. */
  activeSubagentCount(): number;
  /** Whether the call still owns a reply wait. */
  holdsWait(toolUseId: string): boolean;
  /** Tasks whose completion notification has not been published. */
  activeTaskCount(): number;
  /** Work a run waits for: every tracked task and pending result except
   *  standing work and children that the agent or the runtime interrupted. */
  awaitedTaskCount(): number;
  /** Awaited work other than reply waits, including pending result delivery. */
  liveWorkReferences(): WorkReference[];
  /** Observes admission, settlement, and interruption, including non-command work. */
  observeWorkChanges(listener: () => void): () => void;
}
