import { admitCurrentModelsDocument, type RawApi } from "../src/infra/providers/llm/models/models-document.js";
import { readBoundedModelsResponse } from "../src/infra/providers/llm/models/models.js";
import { canonicalModelId, parseCanonicalModelGeneration, type ModelGeneration } from "../src/infra/providers/model-id.js";
import { ROLE_MODEL_DEFAULTS, type RoleModelDefault } from "../src/orchestration/config/models/role-model-defaults.js";
import { exitWithVerdict, type FreshnessVerdict } from "./engine-freshness.js";

// Keep both sides of the generation: GPT names the product after it, Claude before it.
function product(id: string) {
  const model = canonicalModelId(id);
  const prefix = model.match(/^(.+?)-\d/)?.[1];
  if (!prefix) return undefined;
  const generation = parseCanonicalModelGeneration(model, prefix);
  if (!generation) return undefined;
  return { model, line: model.replace(/-\d+(?:\.\d+)?(?=-|$)/, "-#"), ...generation };
}

function compare(a: ModelGeneration, b: ModelGeneration): number {
  return a.major - b.major || a.minor - b.minor;
}

/** Check all shipped preferences against the live catalog, without consulting the release account's model list. */
export function roleModelFreshness(catalog: RawApi, defaults: { readonly [role: string]: RoleModelDefault }): FreshnessVerdict {
  const choices = Object.entries(defaults).flatMap(([role, entry]) =>
    entry.preferences.map(({ family, model }) => ({ role, family, model: canonicalModelId(model) })),
  );
  const groups = Map.groupBy(choices, ({ family, model }) => `${family}: ${model}`);
  const stale: string[] = [];
  const unknown: string[] = [];
  for (const [label, group] of groups) {
    const first = group[0];
    if (!first) continue;
    const roles = [...new Set(group.map(({ role }) => role))].join(", ");
    const shipped = product(first.model);
    const latest = Object.values(catalog[first.family]?.models ?? {})
      .map(({ id }) => product(id))
      .filter((row) => row !== undefined)
      .filter((row) => row.line === shipped?.line)
      .sort((a, b) => compare(b, a))[0];
    if (!shipped || !latest || compare(latest, shipped) < 0) {
      unknown.push(`Cannot verify ${label} (${roles}) on models.dev`);
    } else if (compare(latest, shipped) > 0) {
      stale.push(`${label} -> ${latest.model} (${roles})`);
    }
  }
  if (stale.length) {
    return { status: "fail", lines: [...stale, ...unknown, "Ask the user whether to update the listed role defaults before changing them."] };
  }
  if (unknown.length) return { status: "blocked", lines: unknown };
  return { status: "pass", lines: [`${choices.length} role preferences are current on models.dev`] };
}

async function checkLiveCatalog(): Promise<FreshnessVerdict> {
  let catalog: RawApi;
  try {
    const response = await fetch("https://models.dev/catalog.json", { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return { status: "blocked", lines: [`models.dev returned HTTP ${response.status}`] };
    catalog = admitCurrentModelsDocument(await readBoundedModelsResponse(response)).document;
  } catch {
    return { status: "blocked", lines: ["Could not fetch or validate the live models.dev catalog"] };
  }
  return roleModelFreshness(catalog, ROLE_MODEL_DEFAULTS);
}

if (import.meta.main) exitWithVerdict("role models", await checkLiveCatalog());
