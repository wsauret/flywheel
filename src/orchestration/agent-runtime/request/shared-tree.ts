import type { FirstPartyModuleComposition } from "../../module-contract/module-catalog.js";

/**
 * What every agent of one chat tree shares while the tree's shared agent host can serve it (ARCH-PROVIDERS-006, ARCH-PROVIDERS-031,
 * ARCH-RUNTIME-068). The host's launch fixes the tool list byte for byte, so every agent of the tree plans its tools
 * from one capture of what decides those bytes (`SharedTreeCapture`). A module turned off later narrows only what an
 * agent may call, and a changed shell write guard changes the shell's description when the tree is captured again,
 * while every agent's shell enforces the current guard at once. Each request of the
 * tree prefers the login of the tree's live host among logins whose included quota expires at the same moment, so the
 * tree leaves that login only for a sooner expiring reset or when the login cannot serve.
 */
export interface SharedTree extends SharedTreeCapture {
  readonly treeRootSessionId: string;
  /** The account key (`accessProviderAccountKey`) of the login that the tree's newest live host uses. */
  readonly login: string | undefined;
  /** Keeps the tree while the holder lives, and names `login` as the tree's login while it holds. Returns the
   *  release, which takes effect once. */
  hold(login?: string): () => void;
}

/** What the tree's first holder captured: every input that changes the tool bytes of the tree's host. */
export interface SharedTreeCapture {
  readonly modules: FirstPartyModuleComposition;
  /** Whether the shell's description states the write roots of `shell_write_guard`. The tree keeps one value for all
   *  its agents so that their shell bytes match (ARCH-CONTEXT-018); the shell enforces the current setting
   *  (PI-AGENT-068). */
  readonly shellWriteGuard: boolean;
  /** Whether persistent processes are allowed (`allow_persistent_processes` or the command-line flag). It decides
   *  whether the shell schema offers `persist_after_exit`, so the tree keeps one value for all its agents; execution
   *  still refuses from the live policy (ARCH-TOOLS-034). */
  readonly allowPersistentProcesses: boolean;
  /** The agent types turned off (`[subagents] disabled_types`). They decide the roster and the skill catalog that
   *  every agent of the tree shares, so the tree keeps one value; dispatch refuses from each agent's current
   *  configuration (ARCH-CONTEXT-033). */
  readonly disabledTypes: readonly string[];
  /** The sections of the built-in instructions that are off (`promptSectionsOff`): those of the chat's current turn, or
   *  the configured ones while the chat does not run. Every agent of the tree shares one stable prompt, so the agents
   *  that run keep the selection that the first of them started with (ARCH-CONTEXT-051). */
  readonly promptSectionsOff: readonly string[];
}

/** One holder's use of its chat tree's shared state. */
export interface SharedTreeHold {
  readonly tree: SharedTree;
  /** Ends the use. Takes effect once. */
  readonly release: () => void;
}

/** One chat tree's shared state, and what decides the instruction sections that its agents run with. */
interface HeldTree {
  readonly tree: SharedTree;
  /** The runs of agents that hold the tree now. */
  agentRuns: number;
  sectionsOff: readonly string[];
}

const trees = new Map<string, HeldTree>();

/** The instruction sections that are off in the current turn of each running chat, by the chat's session id, read from
 *  the run that owns them. */
const chatSections = new Map<string, () => readonly string[]>();

/** Lets the agents that the chat `chatSessionId` starts take the sections that are off in its current turn, which
 *  `sectionsOff` reads, until the returned release. A chat's later run replaces an earlier one, whose release then does
 *  nothing. */
export function shareChatSections(chatSessionId: string, sectionsOff: () => readonly string[]): () => void {
  chatSections.set(chatSessionId, sectionsOff);
  return () => {
    if (chatSections.get(chatSessionId) === sectionsOff) chatSections.delete(chatSessionId);
  };
}

/** The sections that are off in the current turn of the chat `chatSessionId`, or undefined while no run of it is live. */
export function chatSectionsOff(chatSessionId: string): readonly string[] | undefined {
  return chatSections.get(chatSessionId)?.();
}

/** The login of the live shared host of the chat tree rooted at `treeRootSessionId`, read without holding the tree, so
 *  the tree's chat, which keeps its own engine, prefers that login too. */
export function treeLogin(treeRootSessionId: string): string | undefined {
  return trees.get(treeRootSessionId)?.tree.login;
}

/**
 * Holds the shared state of the chat tree rooted at `treeRootSessionId`. The first holder creates it with what
 * `capture` returns; later holders get that capture, whatever the selection and the configuration are now. The state is
 * removed when its last holder releases it, so the next holder captures again.
 *
 * The instruction sections follow the tree's running agents, not its holders: `runsAgent` states that the holder runs
 * an agent, or plans one, and the first such holder while no other runs takes the sections of `capture` again. A
 * pre-start of a shown chat's host holds the tree for as long as a client shows the chat, and no agent runs in it.
 */
export function holdSharedTree(treeRootSessionId: string, capture: () => SharedTreeCapture, runsAgent = false): SharedTreeHold {
  let held = trees.get(treeRootSessionId);
  if (held === undefined) {
    held = createTree(treeRootSessionId, capture());
    trees.set(treeRootSessionId, held);
  } else if (runsAgent && held.agentRuns === 0) held.sectionsOff = capture().promptSectionsOff;
  const { tree } = held;
  const releaseTree = tree.hold();
  if (!runsAgent) return { tree, release: releaseTree };
  const running = held;
  running.agentRuns += 1;
  let released = false;
  return {
    tree,
    release: () => {
      if (released) return;
      released = true;
      running.agentRuns -= 1;
      releaseTree();
    },
  };
}

function createTree(treeRootSessionId: string, captured: SharedTreeCapture): HeldTree {
  let holders = 0;
  // The logins of the live holders that name one, from the oldest.
  const logins: { readonly login: string }[] = [];
  const created: HeldTree = {
    agentRuns: 0,
    sectionsOff: captured.promptSectionsOff,
    tree: {
      ...captured,
      get promptSectionsOff() { return created.sectionsOff; },
      treeRootSessionId,
      get login() { return logins.at(-1)?.login; },
      hold(login) {
        holders += 1;
        const named = login === undefined ? undefined : { login };
        if (named !== undefined) logins.push(named);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          holders -= 1;
          if (named !== undefined) logins.splice(logins.indexOf(named), 1);
          if (holders === 0 && trees.get(treeRootSessionId) === created) trees.delete(treeRootSessionId);
        };
      },
    },
  };
  return created;
}
