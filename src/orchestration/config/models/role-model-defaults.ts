import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js";
import type { Effort } from "../../../infra/definitions/workflow/workflow-types.js";
import { normalizeSelectableModelId } from "./model-compatibility.js";
import type { RankedModelTier } from "./model-tiers.js";
import { canonicalRoleId } from "../retired-config-names.js";

interface RoleModelPreference {
  model: string;
  effort: Effort;
}

export interface RoleModelCandidate extends RoleModelPreference {
  family: ModelFamily;
}

type CodedFamily = "openai" | "anthropic" | "google";

interface CodedPreference extends RoleModelPreference {
  readonly family: CodedFamily;
}

/** A role tries models in order, including later choices in the same family (PI-MODEL-016). */
export type RoleModelPreferences = readonly [CodedPreference, ...CodedPreference[]];

/** The tier a role falls back to when no coded preference is reachable, and the effort it runs at there. */
interface RoleTierFallback {
  readonly tier: RankedModelTier;
  readonly effort: Effort;
}

/** Without a benchmark fallback, the role uses its first preference's price tier and effort. */
export interface RoleModelDefault {
  readonly preferences: RoleModelPreferences;
  readonly fallback?: RoleTierFallback;
}

type RoleModelDefaults = { readonly [K in string]: RoleModelDefault };

const astra = { family: "openai", model: "gpt-6.3-astra", effort: "medium" } as const;
const sol = { family: "openai", model: "gpt-6.2-sol", effort: "xhigh" } as const;
const opus = { family: "anthropic", model: "claude-opus-5.5", effort: "high" } as const;
const fable = { family: "anthropic", model: "claude-fable-5.2", effort: "high" } as const;
const haiku = { family: "anthropic", model: "claude-haiku-5.5", effort: "high" } as const;
const neon = { family: "google", model: "gemini-4-neon", effort: "high" } as const;
const carbon = { family: "google", model: "gemini-4-carbon", effort: "high" } as const;
const hydrogen = { family: "google", model: "gemini-4-hydrogen", effort: "high" } as const;

const workflow = [astra, opus, sol, neon] as const;
const explorer = [{ ...sol, effort: "low" }, haiku, hydrogen] as const;
const reviewer = [sol, opus, neon] as const;
const title = [
  { family: "openai", model: "gpt-6-luna", effort: "low" },
  { ...haiku, effort: "low" },
  { ...hydrogen, effort: "low" },
] as const;

/** Benchmark reports identify entries by reference. Share preferences, not role objects. */
export const ROLE_MODEL_DEFAULTS = {
  chat: { preferences: [astra, neon, opus, sol] },
  advisor: { preferences: [carbon, fable, { ...astra, effort: "high" }] },
  "workflow-agent": { preferences: workflow },
  implementer: { preferences: workflow, fallback: { tier: "mid", effort: "xhigh" } },
  explorer: { preferences: explorer, fallback: { tier: "mid", effort: "medium" } },
  ship: { preferences: explorer },
  reviewer: { preferences: reviewer },
  "reviewer-quality": { preferences: reviewer, fallback: { tier: "mid", effort: "xhigh" } },
  "reviewer-elegance": { preferences: reviewer, fallback: { tier: "mid", effort: "medium" } },
  "reviewer-mechanism": { preferences: reviewer, fallback: { tier: "mid", effort: "medium" } },
  "reviewer-design": { preferences: [{ ...fable, effort: "medium" }, carbon, { ...astra, effort: "high" }] },
  "reviewer-data-integrity": { preferences: reviewer },
  "reviewer-performance": { preferences: reviewer },
  "reviewer-security": { preferences: reviewer },
  "reviewer-uat": { preferences: reviewer },
  "learning-review": { preferences: reviewer },
  "memory-curation": { preferences: reviewer },
  "title-generation": { preferences: title },
  "benchmark-judge": { preferences: reviewer },
} satisfies RoleModelDefaults;

/** Unknown reviewer subtypes inherit Reviewer; all other dynamic seats inherit Workflow Agent. */
export function roleModelDefault(roleId: string): RoleModelDefault {
  const canonicalRole = canonicalRoleId(roleId);
  return Object.entries(ROLE_MODEL_DEFAULTS).find(([id]) => id === canonicalRole)?.[1]
    ?? (canonicalRole.startsWith("reviewer-") ? ROLE_MODEL_DEFAULTS.reviewer : ROLE_MODEL_DEFAULTS["workflow-agent"]);
}

/** The first preference in the family required by the caller. */
export function codedRolePreference(roleId: string, family: CodedFamily): RoleModelPreference {
  // SAFETY: Every shipped role has a preference for each coded family.
  const { model, effort } = roleModelDefault(roleId).preferences.find((preference) => preference.family === family)!;
  return { model, effort };
}

/** Select the first coded preference available under the active profile's
 *  provider listing. Returns undefined when no preference is listed, so the
 *  caller can use the role's tier fallback. */
export function selectRoleModelDefault(
  roleId: string,
  availableModels: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined,
): RoleModelCandidate | undefined {
  return reachableRoleModelDefaults(roleModelDefault(roleId).preferences, availableModels)[0];
}

/** The coded preferences that the active profile's provider listing names, in the role's order. */
export function reachableRoleModelDefaults(
  preferences: RoleModelPreferences,
  availableModels: ReadonlyMap<ModelFamily, ReadonlySet<string>> | undefined,
): RoleModelCandidate[] {
  return preferences.flatMap(({ model, effort }) => {
    const normalized = normalizeSelectableModelId(model);
    for (const [family, familyModels] of availableModels ?? []) {
      for (const listed of familyModels) {
        if (normalizeSelectableModelId(listed) === normalized) return [{ model: normalized, effort, family }];
      }
    }
    return [];
  });
}
