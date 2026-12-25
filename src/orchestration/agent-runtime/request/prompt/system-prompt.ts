/**
 * System prompt builder and rendering helpers.
 *
 * `buildSystemPrompt` is the single entry point for runtime system prompts.
 * It pre-renders the tool and guideline blocks and assembles the parts in the
 * correct order. Every chat opens with the chat body (model-chat-body.ts);
 * every other agent opens with the core prompt.
 *
 * Env primitives (detectShell, heldGitStatus, etc.) live in env-detection.ts.
 */

import { SYSTEM_PROMPT_SEPARATOR, type SystemPromptTiers } from "../../llm/system-prompt-tiers.js";
import { canUseCheckpoint, renderSessionNotesGuidance } from "../../../../infra/definitions/agent-assets/session-notes.js";
import { GLOBAL_GUIDELINE_ID, renderGlobalGuidelines, type GlobalGuidelineId } from "./global-guidelines.js";
import { systemPromptText as bundledSystemPrompt } from "../../../../infra/definitions/agent-assets/manifest.js";
import { bundledAgentAsset, type AgentAssetName } from "../../../../infra/definitions/agent-assets/system-prompt.js";
import type { RuntimeTool } from "../../tools/types.js";
import { joinRuns, renderCapabilitySections, runsText, SECTION_TERM, startsAgents, trimRuns, type CapabilityCheck, type SectionRun } from "../../../../infra/definitions/capability-text.js";
import type { KernelPromptSectionId } from "../../../../protocol/settings/prompt-sections.js";
import type { SessionIdentity } from "../../../session/control/messaging/session-messaging.js";
import { renderSessionIdentity } from "./session-identity-prompt.js";
import { FLYWHEEL_CHAT_HOST, orchestrationRule, renderAgentGuidance, renderChatBody, type ModelGuidance } from "./model-chat-body.js";
import { MESSAGE_SESSION_TOOL_NAME } from "../../../session/conversation/reply-wait-cells.js";
import { LIST_SESSIONS_TOOL_NAME } from "../../tools/sessions/list-sessions.js";
import type { AgentPurpose } from "../../types.js";
import { checkpointRoleForPurpose, isLaunchedAgent } from "./agent-purpose.js";

type ToolPromptFields = Pick<RuntimeTool, "name" | "action" | "description" | "promptGuidelines" | "livePromptGuidelines" | "promptCatalog" | "promptCatalogSections" | "promptExamples">;

export type PromptKind = "chat" | "workflow-agent" | "subagent" | "headless";


// ── Rendering helpers ──────────────────────────────────────────────

/** `text` as one run of the kernel's section `section`. */
const inSection = (section: KernelPromptSectionId, text: string): readonly SectionRun[] => [{ section, text }];

/** The guidelines and examples of the request's tools. It lists no tools: the tool definitions of the request are
 *  the one catalog (ARCH-CONTEXT-035). */
function renderToolContext(
  tools: ReadonlyArray<ToolPromptFields>,
  extraGuidelines: readonly string[],
  worktreeGuidelines: readonly string[],
): readonly SectionRun[] {
  if (tools.length === 0) return [];

  const allGuidelines: string[] = [];
  for (const t of tools) {
    if (t.promptGuidelines) allGuidelines.push(...t.promptGuidelines);
    if (t.livePromptGuidelines) allGuidelines.push(...t.livePromptGuidelines());
  }
  allGuidelines.push(...extraGuidelines);
  const unique = [...new Set(allGuidelines)];
  const list = (guidelines: readonly string[]): string => guidelines.map((g) => `- ${g}`).join("\n");
  const guidelines = joinRuns([
    unique.length > 0 ? inSection("tools", `Guidelines:\n${list(unique)}`) : [],
    worktreeGuidelines.length > 0 ? inSection("worktrees", list(worktreeGuidelines)) : [],
  ], "\n");

  const examples: string[] = [];
  for (const t of tools) {
    if (t.promptExamples) examples.push(`## ${t.name}\n${t.promptExamples}`);
  }
  return joinRuns([guidelines, examples.length > 0 ? inSection("tools", `# Examples\n\n${examples.join("\n\n")}`) : []], "\n\n");
}

/** The label of the part that holds the instruction files of the working directory. */
export const INSTRUCTION_FILES_PART = "AGENTS.md instructions";

function renderScratchpadBlock(scratchDir: string): string {
  return `# Scratchpad Directory

This session's scratchpad for temporary files:
\`${scratchDir}\`

Put scratch scripts, intermediate data, and working files of an analysis, an experiment, or a verification here. Use \`/tmp\` or another system temp directory only when the user asks. A file or change that the request asks for belongs at its requested path: build it there, or copy each verified version there at once, and never keep it only in the scratchpad.

Scratch is disposable, so nothing durable may depend on it. Create, overwrite, and delete files there freely. Flywheel deletes a large entry only after three days without a write, so the space stays used until then. Delete each large thing that you made, such as a repository clone, a project or store copy, a dependency install, a build output, or a sandbox home, as soon as the step that needed it is done, and before you end your turn.`;
}

/** The catalog that `tool` adds to the prompt, as the section `<tool>-catalog` of the module that owns the tool. */
function renderCatalog({ name, promptCatalog = "", promptCatalogSections = {} }: ToolPromptFields, has: CapabilityCheck): readonly SectionRun[] {
  const lines = new Map(Object.entries(promptCatalogSections).map(([id, section]) => [`- ${id}: `, section]));
  return joinRuns(promptCatalog.split("\n").map((text) => {
    const section = [...lines].find(([start]) => text.startsWith(start))?.[1];
    return section === undefined ? [{ section: `${name}-catalog`, text }] : has(`${SECTION_TERM}${section}`) ? [{ section, text }] : [];
  }), "\n");
}

// ── Defaults ──────────────────────────────────────────────────────

/** The renderings of the bundled agent assets for each tree check. The tree check is memoized per capture, so every
 *  request of one tree renders each asset once. */
const renderedAgentAssets = new WeakMap<CapabilityCheck, Map<AgentAssetName, readonly SectionRun[]>>();

/** `text` as the prompt states it for `has`. Only the bundled asset carries capability markers (ARCH-CONTEXT-033): a
 *  text that a person wrote, which differs from the bundled bytes, goes out byte for byte, whatever sections are off. */
function renderAgentAsset(text: string, name: AgentAssetName, has: CapabilityCheck): readonly SectionRun[] {
  if (text !== bundledAgentAsset(name)) return inSection("own-instructions", text);
  let rendered = renderedAgentAssets.get(has);
  if (!rendered) {
    rendered = new Map();
    renderedAgentAssets.set(has, rendered);
  }
  let asset = rendered.get(name);
  if (asset === undefined) {
    asset = renderCapabilitySections(text, has);
    rendered.set(name, asset);
  }
  return asset;
}

/** Renders only for a request whose options carry `selfDebug`, which `requestSystemPromptOptions` gives to chat
 *  and workflow agents. `workflows`: the reader can start a workflow or is an agent of one. */
const selfDebugGuideline = (workflows: boolean): string => `To debug ${workflows ? "session, workflow, or provider" : "session or provider"} behavior, query session facts and traces with \`flywheel events search\` (see --help). Before you rerun completed background work after a missed notification, search its completion facts, its handoff facts, and \`chat.entries.appended\`; a completion fact can hold only a preview and a hash.`;

/** The one home of the worktree rule that both child-starting tools share (ARCH-CONTEXT-035). */
const WORKTREE_OWNERSHIP_GUIDELINE = "When cwd targets a Git worktree, the parent keeps ownership of integrating and cleaning up that worktree.";
const CHILD_STARTING_TOOLS: ReadonlySet<string> = new Set(["subagent", "workflow"]);

/** An unattended chat completes one request for a client with no person available to answer questions
 *  (PI-AGENT-121): its final reply is the result, so it never ends with an offer of more work. A subagent and a
 *  workflow agent learn that they run unattended from their finishing section (`renderAgentGuidance`). */
const UNATTENDED_CHAT_GUIDANCE = `WORKING UNATTENDED:
You complete one request without a person available to answer questions. Your final reply is the result: never end it with an offer of more work.`;

/** The core prompt's term for an unattended chat, whose completion check replaces the verification scope limits
 *  that serve a person who reviews the work. */
export const UNATTENDED_CHAT_TERM = "purpose:unattended-chat";
/** The doctrine's term for an agent that another agent started, which leaves publication to the chat that started
 *  the work (PI-AGENT-190). */
export const LAUNCHED_AGENT_TERM = "purpose:launched-agent";

/** Holds the purpose term `held` beside a tree check. A run's purpose is no capability of its tree, so only the render
 *  of the asset that reads the term answers it, and every other reader gets the asset's other branch. Memoized, so the
 *  asset renders once per tree check. */
function purposeCheck(held: string): (has: CapabilityCheck) => CapabilityCheck {
  const checks = new WeakMap<CapabilityCheck, CapabilityCheck>();
  return (has) => {
    let check = checks.get(has);
    if (!check) {
      check = (term) => term === held || has(term);
      checks.set(has, check);
    }
    return check;
  };
}
const unattendedChatCheck = purposeCheck(UNATTENDED_CHAT_TERM);
const launchedAgentCheck = purposeCheck(LAUNCHED_AGENT_TERM);

/** The doctrine that `opts` renders. An unattended chat leaves out the bundled doctrine, as a headless task does
 *  (PI-AGENT-121): its elegance and publication guidance serves a person who reviews the work. An agent that another
 *  agent started reads who publishes its changes in place of the publication procedure (PI-AGENT-190). A doctrine that
 *  a person wrote, which differs from the bundled bytes, still goes out whole. While Commit and push is off, the bundled
 *  statement that edits stay uncommitted follows it (PI-AGENT-008), because the person's file replaces that statement
 *  with the rest of the bundled doctrine. */
function renderedDoctrine(opts: BuildSystemPromptOptions): readonly SectionRun[] {
  const { engineeringDoctrine: doctrine } = opts;
  if (doctrine === undefined) return [];
  const has = opts.purpose !== undefined && isLaunchedAgent(opts.purpose) ? launchedAgentCheck(opts.capabilities) : opts.capabilities;
  const bundled = bundledAgentAsset("engineering-doctrine.md");
  const unattendedChat = opts.purpose?.kind === "unattended-chat";
  const rendered = renderAgentAsset(doctrine, "engineering-doctrine.md", has);
  if (doctrine === bundled) return unattendedChat ? [] : rendered;
  if (unattendedChat || has("section:publishing")) return rendered;
  // With every section off, the bundled doctrine is that statement alone, or nothing without a shell.
  const uncommitted = renderCapabilitySections(bundled, (term) => !term.startsWith(SECTION_TERM) && has(term));
  return joinRuns([trimRuns(rendered), trimRuns(uncommitted)], SYSTEM_PROMPT_SEPARATOR);
}

// ── Top-level builder ─────────────────────────────────────────────

export interface BuildSystemPromptOptions {
  /** Core prompt of this realm, resolved from the startup-selected overlay
   *  roots by `loadSystemPrompt` (ARCH-DIRECTORIES-003). It opens the prompt of
   *  every agent that is not a chat; a chat opens with the chat body instead.
   *  Absent only for a caller with no realm, such as prompt tooling and unit
   *  tests, which then render the compiled-in prompt. */
  corePrompt?: string;
  /** Engineering doctrine of this realm (writing, elegance, and anti-pattern
   *  guidance), resolved by `loadEngineeringDoctrine`. Absent for agents that
   *  neither author nor judge code, whose prompt then omits it. An empty text is
   *  a person's empty file, not an absent doctrine. A check agent omits it even
   *  when it is given. */
  engineeringDoctrine?: string;
  agentsMd?: string;
  /** The guidance blocks of the serving model, when it has an entry. A chat renders its chat blocks in the chat body;
   *  a subagent or a workflow agent renders its agent blocks after its finishing section. */
  modelGuidance?: ModelGuidance;
  tools: ReadonlyArray<ToolPromptFields>;
  /** Resolved `<env>` block of this runner's directory pair. Absent for a
   *  caller with no environment, such as prompt tooling and unit tests. */
  envBlock?: string;
  /** Session-scoped scratchpad directory; renders the scratchpad section. */
  scratchDir?: string;
  /** Whether this conversation has a store-backed checkpoint. Its guidance
   *  renders in the conversation tier. */
  checkpointAvailable?: boolean;
  promptKind: PromptKind;
  /** Runtime purpose controls private-context placement. Prompt tooling that
   *  has no runtime purpose keeps the existing session-tier placement. */
  purpose?: AgentPurpose;
  /** Interactive chat-host guidance. Utility and background runners omit it. */
  chatHost?: { readonly communication: true };
  /** The worker has no conversational channel and must complete by handoff. */
  unattended?: true;
  /** The host exposes durable session diagnostics to this runner. */
  selfDebug?: true;
  globalGuidelineIds?: readonly GlobalGuidelineId[] | null;
  /** The tree check of this request (ARCH-CONTEXT-033): every agent of a chat tree gets the same answers, so the
   *  text that renders from it keeps the tree's shared prompt bytes. */
  capabilities: CapabilityCheck;
  /** Module-owned fragments pinned with one provider request, in contribution order. Each fragment's contribution id
   *  labels its part. */
  moduleFragments?: readonly ModulePromptFragment[];
  /** Who this session is. The section renders while `list_sessions` is planned. */
  sessionIdentity?: SessionIdentity;
}


/** One module's prompt fragment and the id of the contribution that renders it. A string belongs to the module's
 *  section with that id. */
export interface ModulePromptFragment {
  readonly id: string;
  readonly text: string | readonly SectionRun[];
}

/** How a later change of a part reaches a conversation whose system prompt is fixed (ARCH-CONTEXT-044). Only a new
 *  context, model, code, or tool surface renders the prompt again; every other change is an appended entry:
 *  - `replace`: the entry states the new text in full, or the removal of the part.
 *  - `catalog`: the entry states the added, removed, and changed `- id: text` lines.
 *  - `hold`: no entry. The part keeps the text of the context's opening; the environment and date reminders own
 *    every host fact that can change. */
export type SystemPromptPartChange = "replace" | "catalog" | "hold";

/** Labeled prompt part, in assembly order. The tier decides which prompt-cache
 *  block the part joins: every stable part precedes every session part, and
 *  every session part precedes every conversation part. The label is unique in one prompt. The runs name the section
 *  of the built-in instructions that each piece of the text belongs to (ARCH-CONTEXT-051); joined, they are `text`.
 *  Diagnostic surface for prompt-size tooling (scripts/dump-prompt.ts). */
export type SystemPromptPart = { label: string; text: string; runs: readonly SectionRun[]; tier: keyof SystemPromptTiers; change: SystemPromptPartChange };

/** Assemble the labeled parts of one system prompt. Every agent of a workflow
 *  gets the same stable tier, so sibling agents share one prompt-cache prefix.
 *  The prompt carries no brief: an agent's brief is a turn of its conversation. */
export function buildSystemPromptParts(opts: BuildSystemPromptOptions): SystemPromptPart[] {
  const { agentsMd, tools, envBlock, capabilities: has } = opts;
  const hasShell = has("bash");
  const hasCheckpoint = canUseCheckpoint(opts.checkpointAvailable === true, new Set(tools.map((tool) => tool.name)));
  const hasMessageSession = tools.some((tool) => tool.name === MESSAGE_SESSION_TOOL_NAME);
  const listsSessions = tools.some((tool) => tool.name === LIST_SESSIONS_TOOL_NAME);
  const selectedGuidelineIds = opts.globalGuidelineIds ?? null;
  const baseGuidelines = renderGlobalGuidelines(selectedGuidelineIds ?? Object.values(GLOBAL_GUIDELINE_ID), has);
  const guidelines = [
    ...baseGuidelines,
    ...(selectedGuidelineIds === null && opts.selfDebug === true && hasShell ? [selfDebugGuideline(has("workflow") || opts.purpose?.kind === "workflow-agent")] : []),
  ];
  const childrenUseWorktrees = has("section:worktrees") && hasShell && tools.some((tool) => CHILD_STARTING_TOOLS.has(tool.name));
  const toolContext = renderToolContext(tools, guidelines, childrenUseWorktrees ? [WORKTREE_OWNERSHIP_GUIDELINE] : []);

  // Each part is trimmed, so file-sourced blocks (trailing newlines) and template interpolation cannot double up blank
  // lines around the separators. A part without text, such as one whose sections are all off, is left out, so no empty
  // separator segment survives.
  const parts: SystemPromptPart[] = [];
  const inTier = (tier: keyof SystemPromptTiers) => (label: string, content: readonly SectionRun[], change: SystemPromptPartChange = "replace"): void => {
    const runs = trimRuns(content);
    if (runs.length > 0) parts.push({ label, text: runsText(runs), runs, tier, change });
  };
  const stable = inTier("stable");
  const session = inTier("session");
  const conversation = inTier("conversation");

  const chat = opts.chatHost?.communication === true;
  const writesFiles = has("edit") || has("write");
  const doctrine = (): void => stable("engineering doctrine", renderedDoctrine(opts));
  if (chat) {
    stable("chat body", renderChatBody(opts.modelGuidance?.chat ?? [], has, FLYWHEEL_CHAT_HOST));
    doctrine();
  } else {
    stable("core system prompt", renderAgentAsset(opts.corePrompt ?? bundledSystemPrompt, "system-prompt.md", opts.purpose?.kind === "unattended-chat" ? unattendedChatCheck(has) : has));
    if (opts.purpose?.kind === "subagent" || opts.purpose?.kind === "workflow-agent") {
      stable("agent guidance", renderAgentGuidance(opts.modelGuidance?.agent ?? [], hasMessageSession, has));
    }
    doctrine();
    // The chat body states the same rule as a commitment. It appears only when the request can dispatch work through
    // the subagent or workflow tool: the actual request surface, not the runner kind, is the authority.
    if (startsAgents(has)) stable("proportionality", inSection("delegation", `PROPORTIONALITY:\n${orchestrationRule(has)}`));
  }
  stable("tool context", toolContext);
  for (const tool of tools) if (tool.promptCatalog) stable(`${tool.name} catalog`, renderCatalog(tool, has), "catalog");
  if (opts.unattended && opts.purpose?.kind === "unattended-chat") stable("working unattended", inSection("basics", UNATTENDED_CHAT_GUIDANCE));
  if (agentsMd) stable(INSTRUCTION_FILES_PART, inSection("own-instructions", `# AGENTS.md Instructions\n\n${agentsMd}\n\nThese files are loaded for you and every agent you start: do not read them again or restate them in a dispatch prompt. Before you change files in a directory that no section above names, read the AGENTS.md file that governs it.`));
  else if (hasShell || writesFiles) {
    stable(INSTRUCTION_FILES_PART, inSection("own-instructions", "No AGENTS.md file is loaded for your working directory. Before you change files in a directory below it, read the AGENTS.md file that governs it, if one exists."));
  }

  const workflowAgent = opts.purpose?.kind === "workflow-agent";
  const privateContext = (): void => {
    const append = workflowAgent ? conversation : session;
    // An agent that can neither run a shell nor write files cannot touch the
    // scratchpad. A file writer needs its path: a `submit: file` output is
    // accepted only inside it.
    if (opts.scratchDir && (hasShell || writesFiles)) append("scratchpad", inSection("scratchpad", renderScratchpadBlock(opts.scratchDir)));
    // The section states how a session reaches the sessions around it that it did not start, which list_sessions
    // lists; an unattended chat that messages only its own children has neither.
    if (opts.sessionIdentity && listsSessions) append("session identity", inSection("session-identity", renderSessionIdentity(opts.sessionIdentity, has)));
  };
  if (!workflowAgent) privateContext();
  if ((opts.purpose?.kind === "workflow-agent" || opts.purpose?.kind === "subagent") && opts.purpose.inheritedIntent !== undefined) {
    session("inherited design intent", inSection("inherited-intent", opts.purpose.inheritedIntent));
  }
  for (const fragment of opts.moduleFragments ?? []) session(fragment.id, typeof fragment.text === "string" ? [{ section: fragment.id, text: fragment.text }] : fragment.text);
  if (envBlock) session("env", inSection("environment", envBlock), "hold");
  if (workflowAgent) privateContext();
  if (hasCheckpoint) {
    conversation("session checkpoint", inSection("checkpoint", renderSessionNotesGuidance({ has, role: opts.purpose === undefined ? "root" : checkpointRoleForPurpose(opts.purpose) })));
  }
  return parts;
}

/** The tiers that `parts` join into, in assembly order. */
export function joinSystemPromptParts(parts: readonly Pick<SystemPromptPart, "text" | "tier">[]): SystemPromptTiers {
  const join = (tier: keyof SystemPromptTiers): string => parts.filter((part) => part.tier === tier).map((part) => part.text).join(SYSTEM_PROMPT_SEPARATOR);
  return { stable: join("stable"), session: join("session"), conversation: join("conversation") };
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): SystemPromptTiers {
  return joinSystemPromptParts(buildSystemPromptParts(opts));
}
