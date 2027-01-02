import { familyRole } from "../../infra/definitions/agent-definition.js";
import { parseBriefRoleId } from "../../protocol/auth/brief-role-id.js";
import { REMOVED_ROLE_IDS } from "./conversion/retired-config-names.js";
import type { ModelSpeed } from "../../infra/providers/llm/models/model-speed.js";
import type { ProviderRequestOptions } from "../../infra/providers/llm/access/provider-options.js";
import { discoverAgentRoles } from "../../workflows/agents/agent-roles.js";
import type { ProviderConnectionCapture } from "../agent-runtime/request/model-runtime-capture.js";
import type { RoleSettingEntry } from "../session/metadata/schemas.js";

export type RoleId = string;
export const LEARNING_REVIEW_ROLE_ID: RoleId = "learning-review";
export const MEMORY_CURATION_ROLE_ID: RoleId = "memory-curation";
export const TITLE_GENERATION_ROLE_ID: RoleId = "title-generation";
export const SCRIPT_MODEL_CALL_ROLE_ID: RoleId = "script-model-call";
export const CATCH_UP_ROLE_ID: RoleId = "catch-up-summary";
const BENCHMARK_JUDGE_ROLE_ID: RoleId = "benchmark-judge";

type RoleGroupId = "core" | "agents" | "background";

/** Presentation order of the role groups, everywhere roles are listed: the
 *  seat you talk to, the workflow and named agents, then background work.
 *  Clients render this order rather than imposing their own, so the
 *  model surfaces cannot drift apart. */
export const ROLE_GROUP_ORDER: readonly RoleGroupId[] = ["core", "agents", "background"];

export interface RoleMetadata {
  id: RoleId;
  label: string;
  group: RoleGroupId;
  /** Model settings require an enabled module contribution. Config retains the role without one. */
  moduleOwned?: true;
  order: number;
  /** One user-facing line the model modal shows for the selected role. */
  description: string;
}

type RoleMetadataRegistry = { readonly [K in string]: RoleMetadata };


export interface ResolvedRole {
  roleId: RoleId;
  model: string;
  /** Absent when the model takes no effort. The authored effort stays in `setting`. */
  effort?: string;
  /** The authored speed. Whether a request runs fast also depends on its route (`ModelInfo.fast`). */
  speed?: ModelSpeed;
  providerOptions?: ProviderRequestOptions;
  /** Authored policy, retained separately from this transient preview. */
  setting?: RoleSettingEntry & { readonly defaultEffort?: string };
  settingScope?: "session" | "profile";
}

export type ResolvedRoles = ReadonlyMap<RoleId, ResolvedRole>;
export type RoleResolver = (capture?: ProviderConnectionCapture) => Promise<ResolvedRoles>;

export function requireRole(roles: ResolvedRoles, id: RoleId): ResolvedRole {
  const role = roles.get(id)
  if (!role) throw new Error(`Resolved role missing: ${id}`)
  return role
}

export const WORKFLOW_AGENT_ROLE_ID: RoleId = "workflow-agent";
export const TOP_LEVEL_ROLE_IDS: readonly RoleId[] = ["chat", WORKFLOW_AGENT_ROLE_ID];

/** The role whose setting and agent type cover `roleId`: its family role. */
export function parentRoleId(roleId: RoleId): RoleId | undefined {
  return familyRole(roleId);
}

/** Heading above members of a model role family, not above its default. */
export function roleFamilyHeading(roleId: RoleId): string | undefined {
  return parentRoleId(roleId) === "reviewer" ? "Reviewers" : undefined;
}

export const DEFAULT_ROLES = {
  chat: { id: "chat", label: "Main agent", group: "core", order: 0, description: "Replies to you in a session." },
  [WORKFLOW_AGENT_ROLE_ID]: { id: WORKFLOW_AGENT_ROLE_ID, label: "Workflow", group: "agents", order: 0, description: "Runs the agents of workflows." },
  reviewer: { id: "reviewer", label: "Reviewer", group: "agents", order: 1, description: "Reviews code and plans as a subagent." },
  "reviewer-quality": { id: "reviewer-quality", label: "Quality", group: "agents", order: 2, description: "Finds bugs and code that is hard to maintain." },
  "reviewer-elegance": { id: "reviewer-elegance", label: "Elegance", group: "agents", order: 3, description: "Finds code that could be simpler." },
  "reviewer-design": { id: "reviewer-design", label: "Design", group: "agents", order: 4, description: "Reviews screens and wording." },
  "reviewer-data-integrity": { id: "reviewer-data-integrity", label: "Data Integrity", group: "agents", order: 5, description: "Finds ways to lose or damage data." },
  "reviewer-performance": { id: "reviewer-performance", label: "Performance", group: "agents", order: 6, description: "Finds slow or wasteful code." },
  "reviewer-security": { id: "reviewer-security", label: "Security", group: "agents", order: 7, description: "Finds security holes." },
  "reviewer-mechanism": { id: "reviewer-mechanism", label: "Mechanism", group: "agents", order: 8, description: "Checks that the code works as claimed." },
  "reviewer-uat": { id: "reviewer-uat", label: "UAT", group: "agents", order: 9, description: "Tries the change as a user would." },
  explorer: { id: "explorer", label: "Explorer", group: "agents", order: 10, description: "Investigates the codebase without changing it." },
  implementer: { id: "implementer", label: "Implementer", group: "agents", order: 11, description: "Implements scoped tasks as a subagent." },
  ship: { id: "ship", label: "Ship", group: "agents", order: 12, description: "Publishes verified repository changes." },
  advisor: { id: "advisor", label: "Advisor", group: "agents", order: 13, description: "Provides a second opinion." },
  [LEARNING_REVIEW_ROLE_ID]: { id: LEARNING_REVIEW_ROLE_ID, label: "Learning Review", group: "background", moduleOwned: true, order: 0, description: "Reviews sessions for lessons to keep." },
  [MEMORY_CURATION_ROLE_ID]: { id: MEMORY_CURATION_ROLE_ID, label: "Memory Curation", group: "background", moduleOwned: true, order: 1, description: "Proposes how to prune and move memory entries." },
  [TITLE_GENERATION_ROLE_ID]: { id: TITLE_GENERATION_ROLE_ID, label: "Title Generation", group: "background", order: 2, description: "Names new sessions and workflows." },
  [BENCHMARK_JUDGE_ROLE_ID]: { id: BENCHMARK_JUDGE_ROLE_ID, label: "Benchmark Judge", group: "background", moduleOwned: true, order: 3, description: "Evaluates benchmark results." },
  [SCRIPT_MODEL_CALL_ROLE_ID]: { id: SCRIPT_MODEL_CALL_ROLE_ID, label: "Script Model Calls", group: "background", order: 4, description: "Answers single model calls that scripts make." },
  [CATCH_UP_ROLE_ID]: { id: CATCH_UP_ROLE_ID, label: "Catch-up", group: "background", moduleOwned: true, order: 5, description: "Writes what happened while you were away." },
} as const satisfies RoleMetadataRegistry;

export const AGENT_ROLE_IDS: readonly RoleId[] = Array.from(discoverAgentRoles()).sort((a, b) => {
  const orderA = DEFAULT_ROLES[a]?.order ?? Number.POSITIVE_INFINITY;
  const orderB = DEFAULT_ROLES[b]?.order ?? Number.POSITIVE_INFINITY;
  return orderA - orderB || a.localeCompare(b);
});

export const AUX_ROLE_IDS: readonly RoleId[] = [LEARNING_REVIEW_ROLE_ID, MEMORY_CURATION_ROLE_ID, TITLE_GENERATION_ROLE_ID, BENCHMARK_JUDGE_ROLE_ID, SCRIPT_MODEL_CALL_ROLE_ID, CATCH_UP_ROLE_ID];



function isKnownRoleId(roleId: RoleId, registeredBriefIds: ReadonlySet<string> = new Set()): boolean {
  if (roleId in DEFAULT_ROLES) return true;
  if (AGENT_ROLE_IDS.includes(roleId)) return true;
  if (AUX_ROLE_IDS.includes(roleId)) return true;
  const selector = parseBriefRoleId(roleId);
  if (!selector) return false;
  if (selector.personaRole !== undefined) {
    return selector.personaRole in DEFAULT_ROLES || AGENT_ROLE_IDS.includes(selector.personaRole);
  }
  return registeredBriefIds.size === 0 || registeredBriefIds.has(selector.briefId);
}

/** Classify the role ids of a profile's role table. A brief seat is unknown there: only a session sets one. */
export function configRoleRetention(roleId: RoleId): "retained" | "retired" | "unknown" {
  if (REMOVED_ROLE_IDS.has(roleId)) return "retired";
  return parseBriefRoleId(roleId) === undefined && isKnownRoleId(roleId) ? "retained" : "unknown";
}

export function validateRoleIds(roleIds: Iterable<RoleId>, registeredBriefIds: ReadonlySet<string> = new Set()): string[] {
  return Array.from(roleIds).filter((roleId) => !isKnownRoleId(roleId, registeredBriefIds));
}

