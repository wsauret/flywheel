import type { PreparedPackage } from "../../../agent-runtime/request/module-services/review-types.js";
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { readSkillPackageFiles } from "../../../../workflows/skills/skill-context.js";
import type { SkillDefinition, SkillRegistryRevision } from "../../../../workflows/skills/skill-schema.js";
import { prepareSkillPackage } from "./skill-package-planning.js";


export interface LearnedSkillEligibilityInput {
  readonly revision: SkillRegistryRevision;
  /** The skill store of the project. */
  readonly projectStore: string;
}

export interface EligibleLearnedSkill {
  readonly definition: SkillDefinition;
  readonly package: PreparedPackage;
}

function canonicalRoot(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

function eligibleDefinition(definition: SkillDefinition, root: string | undefined): EligibleLearnedSkill | undefined {
  if (definition.managed !== "flywheel" || definition.source.kind !== "filesystem" || definition.source.authority !== "external") return undefined;
  const source = definition.source;
  if (source.linked) return undefined;
  if (root === undefined || !source.canonicalDir.startsWith(`${root}${sep}`)) return undefined;
  const files = readSkillPackageFiles(source, "external");
  if (!files) return undefined;
  const prepared = prepareSkillPackage(files);
  if (!("package" in prepared) || prepared.package.identity.sha256 !== definition.packageIdentity.sha256 || prepared.package.identity.bytes !== definition.packageIdentity.bytes) return undefined;
  return { definition, package: prepared.package };
}

/** Revalidates one named package without scanning the registry. */
export function eligibleLearnedSkill(input: LearnedSkillEligibilityInput, id: string): EligibleLearnedSkill | undefined {
  const definition = input.revision.skills.get(id);
  if (!definition) return undefined;
  return eligibleDefinition(definition, canonicalRoot(input.projectStore));
}
/** Captures exact active Flywheel-managed packages of the project eligible for autonomous learning maintenance. */
export function eligibleLearnedSkills(input: LearnedSkillEligibilityInput): readonly EligibleLearnedSkill[] {
  const root = canonicalRoot(input.projectStore);
  const eligible: EligibleLearnedSkill[] = [];
  for (const definition of input.revision.skills.values()) {
    const candidate = eligibleDefinition(definition, root);
    if (candidate) eligible.push(candidate);
  }
  return eligible.sort((left, right) => left.definition.id.localeCompare(right.definition.id));
}
