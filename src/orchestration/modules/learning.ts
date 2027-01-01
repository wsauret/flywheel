import { existsSync } from "node:fs";
import { createChatLearningReview, learningChatHost } from "./learning/review/chat-review.js";
import { MemoryFactSchemas } from "../../workflows/learning/memory/memory-facts.js";
import { SkillFactSchemas } from "../../workflows/skills/skill-facts.js";
import { createMemoryStoreConfig, memorySnapshotHasBlocks, renderMemorySnapshot } from "./learning/memory-store.js";
import { createManagedPackageWrites } from "./learning/managed-package-writes.js";
import { memoryConfigSection, skillsConfigSection } from "./learning/config.js";
import { convertMarkdownMemory } from "./learning/migrations/markdown-memory.js";
import { migrateMemoryWrittenFacts } from "./learning/migrations/memory-written.js";
import type { LearningScope } from "../../infra/definitions/learning/learning-scope.js";
import { Log } from "../../infra/diagnostics/log.js";
import { moduleRuntimeHandle } from "../../infra/definitions/modules/module-runtime.js";
import type { MutationEvidence } from "../../infra/substrate/file-mutations/mutation-evidence.js";
import type { ModuleRuntimeServices } from "../agent-runtime/request/module-services/module-runtime-services.js";
import { createMemoryTool, type MemoryToolDeps } from "./learning/tools/memory.js";
import { createSkillManageTool, type SkillManageToolDeps } from "./learning/tools/skill-manage.js";
import { LEARNING_REVIEW_ROLE_ID, MEMORY_CURATION_ROLE_ID } from "../config/roles.js";
import type { ToolDeclaration } from "../module-contract/module-seams.js";
import type { FirstPartyModule } from "../module-contract/module-catalog.js";
import type { CliCommandContext, CliNounContribution, CliVerb } from "../module-contract/cli-contribution.js";

/** The durable-learning write surfaces of one runner. Both are always built
 *  for an enabled module so the tool schema surface stays identical across
 *  chat, workers, subagents, and the review fork. */
interface LearningRuntime {
  readonly memory: MemoryToolDeps
  readonly skillManage: SkillManageToolDeps
}

const learningRuntime = moduleRuntimeHandle<LearningRuntime>("learning")

function createLearningRuntime(services: ModuleRuntimeServices): LearningRuntime {
  const { sessionId, sessionEventStore, review } = services
  return {
    memory: {
      accountHome: services.accountHome,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionEventStore ? { store: sessionEventStore } : {}),
      ...(review ? {
        origin: { kind: "review" as const, reviewRunId: review.reviewRunId },
        ...(review.onWritten ? { onWritten: (action: { target: LearningScope; action: string; mutationEvidence?: MutationEvidence }) => review.onWritten?.({ surface: "memory", name: action.target, action: action.action, reach: action.target, ...(action.mutationEvidence ? { mutationEvidence: action.mutationEvidence } : {}) }) } : {}),
      } : {}),
    },
    skillManage: {
      userDataRoot: services.userDataRoot,
      origin: review
        ? { kind: "review", reviewRunId: review.reviewRunId, loadedSkillIds: services.loadedSkillIds }
        : { kind: "agent", sessionId: sessionId ?? services.conversation.providerSessionKey },
      registry: services.definitions.skills,
      ...(services.definitions.publishNow ? { publishDefinitions: services.definitions.publishNow } : {}),
      ...(sessionEventStore ? { store: sessionEventStore } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(review?.onCandidate ? { onCandidate: review.onCandidate } : {}),
      ...(review?.onWritten ? { onWritten: (action: { name: string; action: string; reach: LearningScope; mutationEvidence?: MutationEvidence }) => review.onWritten?.({ surface: "skill", name: action.name, action: action.action, reach: action.reach, ...(action.mutationEvidence ? { mutationEvidence: action.mutationEvidence } : {}) }) } : {}),
      ...(review?.onRecommended ? { onRecommended: review.onRecommended } : {}),
    },
  }
}

const memory = {
  category: "opt-in",
  action: "ui_meta",
  cloneInheritance: "inherit",
  learningReviewExecutable: true,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 9,
  shortForm: { trees: "always", summary: "Save, replace, or remove durable facts about the user and this project that future sessions read." },
  registrations: {
    memory: {
      capabilities: ["learning"],
      create: ({ kernel, modules }) => {
        const runtime = modules.get(learningRuntime)
        return runtime ? { tool: createMemoryTool(runtime.memory, kernel.treeCapabilities) } : { reason: "no memory store available" }
      },
    },
  },
} as const satisfies ToolDeclaration<"learning">;

const skillManage = {
  category: "opt-in",
  action: "ui_meta",
  cloneInheritance: "inherit",
  learningReviewExecutable: true,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 13,
  shortForm: { trees: "always", summary: "Create, patch, archive, restore, or promote managed skill packages." },
  registrations: {
    skill_manage: {
      capabilities: ["learning", "skills"],
      create: ({ modules }) => {
        const runtime = modules.get(learningRuntime)
        if (!runtime) return { reason: "no skill store available" }
        return { tool: createSkillManageTool(runtime.skillManage) }
      },
    },
  },
} as const satisfies ToolDeclaration<"learning" | "skills">;

/** The durable memory block one request carries. Writable only while the
 *  request advertises the memory tool. A snapshot without blocks states only
 *  that memory is empty, so the rules for reading blocks do not render. */
function renderMemoryPromptFragment(snapshot: string, writable: boolean): string {
  if (!memorySnapshotHasBlocks(snapshot)) return `# Durable Memory\n\n${snapshot}`
  const access = writable
    ? "A snapshot of memory at the time it was taken; memory tool writes are durable at once and appear in a later snapshot."
    : "A snapshot of memory at the time it was taken. This snapshot is read-only."
  // A writable snapshot comes with the memory tool, whose description owns what to save and where else it goes.
  const policy = writable
    ? ""
    : " Memory is a scarce, selective profile of the user and their working context across many sessions, not session notes. Keep progress, plans, handoffs, and temporary findings in session notes. Shared repository guidance belongs in AGENTS.md or its existing authority, not memory."
  return `# Durable Memory\n\n${access}${policy} Project reach applies to this project only; global reach follows the user into every project. Each block states its reach and the sha256 of the content loaded here. Entries labeled [protected] are user-owned and permanent until the user edits the memory file. Never use memory or any other tool to change their content or protection marker.\n\n${snapshot}`
}

const skillsCli = () => import("./learning/cli/skills.js")
type SkillsCli = Awaited<ReturnType<typeof skillsCli>>

/** Skill verbs write diagnostics while they read and repair the library, so
 *  the project's debug log opens before a verb runs. `writes` tells from the
 *  arguments whether the invocation can write to the project. One that only
 *  reads opens the log only where the data folder exists, because the log
 *  would create that folder; elsewhere its records go to the account log.
 *  `memory show` opens none: it only reads, after it converts a Markdown
 *  store of an earlier release. Each verb loads its owner on first use, so
 *  the catalog never pulls the command line onto a runtime's startup path. */
function skillsVerb(syntax: string, description: string, writes: (args: readonly string[]) => boolean, run: (skills: SkillsCli, args: readonly string[], context: CliCommandContext) => Promise<void>): CliVerb {
  return {
    syntax,
    description,
    readsProjectData: true,
    run: async (args, context) => {
      const { stateDir } = context.directories
      if (writes(args) || existsSync(stateDir)) await Log.init({ stateDir })
      await run(await skillsCli(), args, context)
    },
  }
}

const skillsNoun = {
  usage: "Usage: flywheel skills <list|why|restore|prune|cleanup|maintain|doctor> [args]",
  verbs: {
    list: skillsVerb("list", "List installed skills with load counts from durable facts.", () => false, (skills, args, { directories }) => skills.runSkillsList(args, directories)),
    why: skillsVerb("why <name>", "Trace a skill's loads and writes to sessions and requests.", () => false, (skills, args, { directories }) => skills.runSkillsWhy(args, directories)),
    restore: skillsVerb("restore <name>", "Restore an archived learned skill.", () => true, (skills, args, { directories }) => skills.runSkillsRestore(args, directories)),
    prune: skillsVerb("prune [--dry-run]", "Archive learned skills with no activity in the window.", (args) => !args.includes("--dry-run"), (skills, args, { directories }) => skills.runSkillsPrune(args, directories)),
    cleanup: { ...skillsVerb("cleanup --force", "Run forced learned-skill corpus cleanup.", (args) => args.includes("--force"), (skills, args, { directories, launcher }) => skills.runSkillsCleanup(args, directories, launcher.scope)), answersHelp: true },
    maintain: skillsVerb("maintain", "Survey or apply learned-skill maintenance.", () => true, (skills, args, { directories, launcher }) => skills.runSkillsMaintain(args, directories, launcher.scope)),
    doctor: skillsVerb("doctor", "Inspect learned skills and repair moved paths.", (args) => args.includes("--fix"), (skills, args, { directories }) => skills.runSkillsDoctor(args, directories)),
  },
} as const satisfies CliNounContribution

const memoryNoun = {
  usage: "Usage: flywheel memory <show|history|maintain> [args]",
  verbs: {
    show: {
      syntax: "show",
      description: "Print both memory stores with usage against their limits.",
      readsProjectData: true,
      run: async (args, { directories }) => {
        const { runMemoryShow } = await import("./learning/cli/memory.js")
        runMemoryShow(args, directories)
      },
    },
    history: {
      syntax: "history [--store project|global] [--json]",
      description: "List this project's memory writes and curation proposals, newest first.",
      readsProjectData: true,
      run: async (args, { directories }) => {
        const { runMemoryHistory } = await import("./learning/cli/memory.js")
        await runMemoryHistory(args, directories)
      },
    },
    maintain: {
      syntax: "maintain",
      description: "Propose a memory curation and print it without changing memory.",
      readsProjectData: true,
      run: async (args, { directories, launcher }) => {
        // A curation writes diagnostics while it runs a provider request.
        await Log.init({ stateDir: directories.stateDir })
        const { runMemoryMaintain } = await import("./learning/cli/memory.js")
        await runMemoryMaintain(args, directories, launcher.scope)
      },
    },
  },
} as const satisfies CliNounContribution

export const learningModule = {
  id: "learning",
  dependencies: [],
  runtime: { handle: learningRuntime, create: createLearningRuntime },
  // Memory and skill families, defined in `src/workflows/`.
  facts: { prefixes: ["memory.", "skill."], sessionSchemas: () => [...MemoryFactSchemas, ...SkillFactSchemas] as const },
  definitionReconciliation: { run: async (input) => { await (await import("./learning/definition-reconciliation.js")).reconcileLearningDefinitions(input) } },
  maintenance: async (input) => (await import("./learning/maintenance/maintenance.js")).maintainLearning(input),
  workspaceMigrations: [
    // The label keys the settlement of the passes, so it names the newest
    // version the pass produces: a workspace settled by an earlier pass runs
    // this one once.
    { phase: "stored-facts", order: 100, label: "memory facts v4", run: ({ dbFile }) => { migrateMemoryWrittenFacts(dbFile) } },
    { phase: "startup-recovery", order: 110, label: "Markdown memory files", run: ({ directories }) => { convertMarkdownMemory(directories) } },
  ],
  contributions: [
    { domain: "chatHosts", id: "learning", value: { handle: learningChatHost, create: createChatLearningReview } },
    { domain: "config", id: "memory", value: memoryConfigSection },
    { domain: "config", id: "skills", value: skillsConfigSection },
    { domain: "modelRoles", id: "learning", value: [LEARNING_REVIEW_ROLE_ID, MEMORY_CURATION_ROLE_ID] },
    { domain: "managedPackageWrites", id: "learning", value: { create: (modules) => {
      const runtime = modules.get(learningRuntime)
      return runtime ? createManagedPackageWrites(runtime.skillManage) : undefined
    } } },
    { domain: "tools", id: "memory", value: { kind: "tool", name: "memory", declaration: memory } },
    { domain: "tools", id: "skill_manage", value: { kind: "tool", name: "skill_manage", declaration: skillManage } },
    { domain: "cli", id: "skills", value: skillsNoun },
    { domain: "cli", id: "memory", value: memoryNoun },
    { domain: "promptSections", id: "learning-memory", value: { name: "Memory", description: "What agents remember about you and the project, and how to keep it.", because: "It goes away with the Learning switch in Agents & workflows." } },
    { domain: "promptFragments", id: "learning-memory", value: {
      order: 0,
      render: ({ tools, memorySnapshot }) => memorySnapshot === null ? undefined : renderMemoryPromptFragment(memorySnapshot, tools.has("memory")),
    } },
    { domain: "memory", id: "learning-memory", value: { snapshot: ({ stateDir, accountHome }, scope) => renderMemorySnapshot(createMemoryStoreConfig(stateDir, accountHome), scope) } },
    { domain: "settings", id: "learning", value: { control: "binary", topic: "Agents & workflows", heading: "Memory and skills", shortcutRank: 160, label: "Learning", description: "Let agents save memories and skills for later sessions." } },
    { domain: "commands", id: "memory", value: {
      id: "memory",
      title: "Memory",
      description: "Tidy saved memories, or list what was saved",
      aliases: [],
      execute: async (host, argument) => (await import("./learning/review/memory-command.js")).runMemoryCommand(host, argument),
    } },
    { domain: "commands", id: "learn", value: {
      id: "learn",
      title: "Learn",
      description: "Look for lessons in this session now",
      aliases: [],
      execute: async (host) => {
        const reviewed = await host.session?.review()
        return reviewed ? { kind: "none" } : { kind: "warning", message: "No active session to review" }
      },
    } },
  ],
} as const satisfies FirstPartyModule;
