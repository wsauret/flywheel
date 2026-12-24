import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Schema } from "effect";
import { bytesIdentity, directoryIdentity, structuredIdentity } from "./campaign/content-identity.js";
import { loadImplementTasks, PLAN_FILE, type ImplementTaskSpec } from "./implement-task/implement-task.js";
import { immutableGitObjectSelector, objectValue, type CommitSnapshot } from "./tasks/task-schema.js";
import { containedPath, isPresent, realDirectoryUnder, realFileUnder } from "./campaign/paths.js";
import { loadResearchTasks, type ResearchAnswerKey } from "./tasks/research-task.js";

/** What a persona's cells produce and how they are scored. */
export const BENCHMARK_MODES = ["research", "reviewer", "implement"] as const;
export type BenchmarkMode = typeof BENCHMARK_MODES[number];

const DEFAULT_IMPLEMENTER_TIMEOUT_MS = 25 * 60 * 1_000;

export interface BenchmarkTask {
  id: string;
  prompt: string;
  contentIdentity: string;
}

/** A research task studies the benchmarked project itself, so its trial reads
 *  `snapshot`, a pinned commit restricted to an explicit path list. A task with
 *  an answer key is also scored for fact recall, asserted traps, and citations. */
export interface ResearchTask extends BenchmarkTask {
  snapshot: CommitSnapshot;
  answerKey?: ResearchAnswerKey;
}

export interface ReviewDefect {
  id: string;
  title: string;
  category: string;
  files: readonly string[];
  catch_criteria: string;
  /** The model whose recorded review reported this defect. Fixtures built from
   *  real reviews carry it; hand-authored fixtures do not. */
  finder?: string;
  /** Whether curation accepted this label. A built fixture drafts every label
   *  as false, and the loader refuses a fixture until each one is accepted or
   *  removed; a hand-authored label carries no field and counts as accepted. */
  accepted?: boolean;
}

/** A manifest with no defects is a control: a reviewed change that no review
 *  found anything in. */
export interface ReviewManifest {
  title: string;
  defects: readonly ReviewDefect[];
  review_prompt_hint: string;
}

/** Size class of the reviewed change, from the changed lines of `diff.patch`.
 *  A plan review has no diff. */
type ReviewStratum = "S1" | "S2" | "S3" | "S4" | "plan";

/** The upper bound of changed lines for each diff stratum; above the last is S4. */
const STRATUM_BOUNDS: readonly (readonly [Exclude<ReviewStratum, "S4" | "plan">, number])[] = [["S1", 50], ["S2", 200], ["S3", 600]];

/** How a commit-source fixture relates to the review it was built from. A
 *  `recorded` fixture pins the commit the recorded reviewer worked on. A
 *  `restore` fixture rebuilds a change reviewed before the public history: it
 *  pins a public commit, and its `base.patch` turns that tree into the review's
 *  base for the changed files, so the rest of the tree is newer than the one
 *  the recorded reviewer saw. */
type ReviewVariant = "recorded" | "restore";
const REVIEW_VARIANTS: readonly ReviewVariant[] = ["recorded", "restore"];

/** Where a review sandbox's files come from: the fixture's vendored `project/`
 *  directory, or a commit of this repository with the reviewed diff applied to
 *  its working tree. */
type ReviewSource = { readonly kind: "project" } | { readonly kind: "commit"; readonly commit: string; readonly variant: ReviewVariant };

/** A review task reviews one change in a sandbox that holds every file the
 *  reviewer reads, so a clone of the repository that holds the fixture can run it. */
export interface ReviewTask extends BenchmarkTask {
  fixtureDir: string;
  manifest: ReviewManifest;
  /** Reviewed artifact: a code diff or an implementation plan. A project source
   *  copies it into the sandbox root; a commit source applies the diff to the
   *  working tree instead. */
  artifact: "diff.patch" | "plan.md";
  source: ReviewSource;
  stratum: ReviewStratum;
  /** The reviewer personas this fixture was written for, from the manifest's
   *  `reviewers` field. Absent on a shared fixture. */
  reviewers?: readonly string[];
}

/** An implementation task plus the direct subagent assignment and a bounded runtime. */
export type ImplementTask = ImplementTaskSpec & BenchmarkTask & { timeoutMs: number };

/** How an implementer task enters the ranking (ARCH-DIRECTORIES-022): a ranked task sets quality, cost, and latency;
 *  a floor task only deducts its failed core and serious checks. `taskTierRule` in `task-tiers.ts` decides it from the
 *  records, and `bench:tiers --check` fails when the committed tier differs. */
const TASK_TIERS = ["ranked", "floor"] as const;
export type TaskTier = typeof TASK_TIERS[number];

/** Audit text that states something: a blank or whitespace-only placeholder fails to decode. */
const AuditText = Schema.NonEmptyString.check(Schema.isPattern(/\S/));

/** The audit that a ranked task needs (ARCH-DIRECTORIES-022): who audited it, when, and a verdict on each failure that
 *  separates settings. Only a behavioral failure may rank; an unstated interface or a harness fault is a task defect,
 *  and an unresolved verdict records a failure that the evidence cannot yet attribute. A task whose audit does not
 *  hold stays floor, and may keep its audit there. */
const TierAuditSchema = Schema.Struct({
  auditor: AuditText,
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  failures: Schema.Array(Schema.Struct({
    failure: AuditText,
    verdict: Schema.Literals(["behavioral", "unstated-interface", "harness-fault", "unresolved"]),
    evidence: AuditText,
  })),
});
const CommittedTierSchema = Schema.Struct({ tier: Schema.Literals(TASK_TIERS), audit: Schema.optionalKey(TierAuditSchema) });
export type CommittedTier = typeof CommittedTierSchema.Type;

const decodeTaskTiers = Schema.decodeUnknownSync(Schema.Record(Schema.String, CommittedTierSchema), { onExcessProperty: "error" });

type BenchmarkTaskSource = Pick<BenchmarkTask, "id" | "prompt">;

interface TasksByPersona {
  readonly [persona: string]: readonly BenchmarkTaskSource[];
}

/** The one project view every research trial reads. A research task studies
 *  the benchmarked project, so its corpus is pinned like its prompt: an include
 *  list keeps earlier results, benchmark fixtures, and archives out, and a
 *  fixed commit keeps every campaign comparable while the live tree moves.
 *  Prompts that name files name them as they exist at this commit. */
export const RESEARCH_SNAPSHOT: CommitSnapshot = {
  commit: immutableGitObjectSelector("85c69871d53e3f1dba2532773dd7db38a93c41b3", "RESEARCH_SNAPSHOT.commit"),
  paths: ["src", "AGENTS.md", "docs/architecture.md", "docs/architecture-intent", "docs/product-intent", "docs/terminology.md"],
};

/** Why a stored research campaign no longer matches the current suite. The pin
 *  is part of each research task, so a campaign whose answers were produced
 *  against another corpus, including the unpinned checkout before the pin,
 *  can be neither resumed nor rescored: its report would mix two corpora. */
export const RESEARCH_TASKS_CHANGED = "Benchmark campaign identity changed: its research tasks do not match the current suite, which reads the corpus pinned by RESEARCH_SNAPSHOT. A campaign created before that pin, or under another pin or other prompts, is read-only evidence; start a new campaign";

/** Read-only open-ended explorer research tasks, all reading RESEARCH_SNAPSHOT
 *  and scored only by pairwise preference. The answer-key tasks live in the
 *  catalog's `researchTasksDir`, each with its own pin. */
const TASKS_BY_PERSONA: TasksByPersona = {
  explorer: [
    {
      id: "session-disposal",
      prompt: "How does session disposal ordering work and what are the data-loss boundaries?",
    },
    {
      id: "model-effort-resolution",
      prompt: "Trace how a workflow agent's model and effort are resolved from config to the provider request.",
    },
    {
      id: "streaming-output",
      prompt: "How does the TUI receive and render streaming output blocks from the runtime?",
    },
  ],
};

/** The fixture members one review cell reads into its sandbox. A commit source
 *  has no project directory, and has a base patch only when the fixture holds
 *  `base.patch`. */
type ReviewFixturePaths =
  | { readonly kind: "project"; readonly artifactPath: string; readonly projectDir: string }
  | { readonly kind: "commit"; readonly artifactPath: string; readonly commit: string; readonly basePatchPath?: string };

type ReviewFixtureDescriptor = Pick<ReviewTask, "id" | "fixtureDir" | "artifact" | "source">;

/** Resolve the fixture members of one review task, refusing anything that is not
 *  a real file or directory inside the fixtures root.
 *
 *  A fixture member is on disk and can change between the catalog load that
 *  first checked it and the copy that uses it, so both moments call this. */
export async function resolveReviewFixture(fixturesRoot: string, task: ReviewFixtureDescriptor): Promise<ReviewFixturePaths> {
  const artifactPath = await realFileUnder(fixturesRoot, join(task.fixtureDir, task.artifact), `${task.id}/${task.artifact}`);
  if (task.source.kind === "commit") {
    const basePatch = join(task.fixtureDir, "base.patch");
    return {
      kind: "commit", artifactPath, commit: task.source.commit,
      ...(await isPresent(basePatch) ? { basePatchPath: await realFileUnder(fixturesRoot, basePatch, `${task.id}/base.patch`) } : {}),
    };
  }
  return {
    kind: "project",
    artifactPath,
    projectDir: await realDirectoryUnder(fixturesRoot, join(task.fixtureDir, "project"), `${task.id}/project`),
  };
}

/** The number of added and removed lines in a unified diff. Only lines inside
 *  a hunk count, so a removed line that starts with "--" is not read as a
 *  file header. */
function changedDiffLines(patch: string): number {
  let changed = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && (line.startsWith("+") || line.startsWith("-"))) changed++;
  }
  return changed;
}

function diffStratum(patch: string): ReviewStratum {
  const changed = changedDiffLines(patch);
  return STRATUM_BOUNDS.find(([, bound]) => changed <= bound)?.[0] ?? "S4";
}

export function benchmarkMode(persona: string): BenchmarkMode {
  return persona === "implementer" ? "implement" : persona.startsWith("reviewer-") ? "reviewer" : "research";
}

function parseDefect(value: ReturnType<typeof objectValue>, fixtureId: string): ReviewDefect {
  const files = value.files;
  if (!Array.isArray(files) || !files.every((file) => typeof file === "string")) {
    throw new Error(`${fixtureId}/manifest.json defect files must be strings`);
  }
  const id = value.id;
  const title = value.title;
  const category = value.category;
  const catchCriteria = value.catch_criteria;
  if (typeof id !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string defects[].id`);
  if (typeof title !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string defects[].title`);
  if (typeof category !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string defects[].category`);
  if (typeof catchCriteria !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string defects[].catch_criteria`);
  const { finder, accepted } = value;
  if (finder !== undefined && typeof finder !== "string") throw new Error(`${fixtureId}/manifest.json defects[].finder must be a string`);
  if (accepted !== undefined && typeof accepted !== "boolean") throw new Error(`${fixtureId}/manifest.json defects[].accepted must be a boolean`);
  // A drafted label is not ground truth until curation accepts it or removes it.
  if (accepted === false) throw new Error(`${fixtureId}/manifest.json defect ${id} is a drafted label; accept it or remove it before the fixture runs`);
  // Absent fields stay absent, so a hand-authored manifest keeps the identity it had before these fields existed.
  return {
    id, title, category, files, catch_criteria: catchCriteria,
    ...(finder === undefined ? {} : { finder }),
    ...(accepted === undefined ? {} : { accepted }),
  };
}

/** A commit source names one full commit ID of this repository; the reviewed
 *  diff applies to that commit's tree, after `base.patch` when the fixture has
 *  one. A source without a variant is `recorded`. */
async function readCommitSource(fixturesRoot: string, fixtureDir: string, fixtureId: string): Promise<ReviewSource | undefined> {
  const path = join(fixtureDir, "source.json");
  if (!await isPresent(path)) return undefined;
  const value = objectValue(JSON.parse(await Bun.file(await realFileUnder(fixturesRoot, path, `${fixtureId}/source.json`)).text()), `${fixtureId}/source.json`);
  const unknown = Object.keys(value).find((key) => key !== "commit" && key !== "variant");
  if (unknown !== undefined) throw new Error(`${fixtureId}/source.json.${unknown} is not a source field`);
  const { commit, variant = "recorded" } = value;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${fixtureId}/source.json commit must be a full 40-character lowercase commit ID`);
  const known = REVIEW_VARIANTS.find((candidate) => candidate === variant);
  if (known === undefined) throw new Error(`${fixtureId}/source.json variant must be one of ${REVIEW_VARIANTS.join(", ")}`);
  return { kind: "commit", commit, variant: known };
}

/** The identity of a commit source. A recorded source keeps the form it had
 *  before variants existed, so earlier campaigns over it keep their identity. */
function commitSourceIdentity(source: ReviewSource): ReviewSource | { kind: "commit"; commit: string } {
  return source.kind === "commit" && source.variant === "recorded" ? { kind: source.kind, commit: source.commit } : source;
}

function parseManifest(value: ReturnType<typeof objectValue>, fixtureId: string): ReviewManifest {
  const defects = value.defects;
  if (!Array.isArray(defects)) throw new TypeError(`${fixtureId}/manifest.json requires a defects array`);
  const parsedDefects = defects.map((defect) => parseDefect(objectValue(defect, `${fixtureId}/manifest.json defect`), fixtureId));
  if (new Set(parsedDefects.map((defect) => defect.id)).size !== parsedDefects.length) {
    throw new Error(`${fixtureId}/manifest.json defect IDs must be unique`);
  }
  const title = value.title;
  const reviewPromptHint = value.review_prompt_hint;
  if (typeof title !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string title`);
  if (typeof reviewPromptHint !== "string") throw new TypeError(`${fixtureId}/manifest.json requires string review_prompt_hint`);
  return { title, defects: parsedDefects, review_prompt_hint: reviewPromptHint };
}

/** A manifest's optional `reviewers` field: a non-empty list of distinct
 *  reviewer persona names. It stays off `ReviewManifest`, so the judge never
 *  sees it and a manifest without it keeps its content identity. */
function parseReviewers(value: unknown, fixtureId: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || !value.every((name) => typeof name === "string" && benchmarkMode(name) === "reviewer")) {
    throw new Error(`${fixtureId}/manifest.json reviewers must be a non-empty list of reviewer-* persona names`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${fixtureId}/manifest.json reviewers must be unique`);
  return value;
}

/** The fixtures one reviewer persona runs: those written for it, or, when no
 *  fixture names it, every shared fixture. */
function fixturesFor(tasks: readonly ReviewTask[], persona: string): readonly ReviewTask[] {
  const dedicated = tasks.filter((task) => task.reviewers?.includes(persona));
  return dedicated.length > 0 ? dedicated : tasks.filter((task) => task.reviewers === undefined);
}

/** The prompt of a fixture that records none in `prompt.md`. */
function reviewPrompt(artifact: ReviewTask["artifact"], hint: string, source: ReviewSource["kind"] = "project"): string {
  if (artifact === "plan.md") {
    return `Review the implementation plan in plan.md against the project in this directory. ${hint}. Verify every claim the plan makes about the code against the code itself before trusting it. Report every defect you find, citing the plan location and the file:line code evidence; be specific enough that a reader can act.`;
  }
  if (source === "commit") {
    return `Review the uncommitted change in this Git repository; git diff shows it. ${hint}. Report every defect you find with file:line and severity; be specific enough that a reader can act.`;
  }
  return `Review the change in diff.patch against the project in this directory. ${hint}. Report every defect you find with file:line and severity; be specific enough that a reader can act.`;
}

/** Load every review fixture under the root, or none when the root is absent. */
async function loadReviewFixtures(fixturesRoot: string): Promise<ReviewTask[]> {
  let entries;
  try {
    entries = await readdir(fixturesRoot, { withFileTypes: true });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const tasks: ReviewTask[] = [];
  for (const entry of entries.filter((candidate) => candidate.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const fixtureDir = await realDirectoryUnder(fixturesRoot, containedPath(fixturesRoot, entry.name), `${entry.name} review fixture`);
    const manifestPath = await realFileUnder(fixturesRoot, join(fixtureDir, "manifest.json"), `${entry.name}/manifest.json`);
    const manifestValue = objectValue(JSON.parse(await Bun.file(manifestPath).text()), `${entry.name}/manifest.json`);
    const manifest = parseManifest(manifestValue, entry.name);
    const reviewers = parseReviewers(manifestValue.reviewers, entry.name);
    // A symlinked plan.md is present and rejected, not skipped in favor of
    // diff.patch: a fixture member that points outside the tree is a fault.
    const artifact: ReviewTask["artifact"] = await isPresent(join(fixtureDir, "plan.md")) ? "plan.md" : "diff.patch";
    const source = await readCommitSource(fixturesRoot, fixtureDir, entry.name) ?? { kind: "project" as const };
    if (source.kind === "commit" && artifact === "plan.md") throw new Error(`${entry.name} reviews a plan, so it cannot apply a diff to a commit source`);
    const recordedPrompt = await isPresent(join(fixtureDir, "prompt.md"))
      ? await Bun.file(await realFileUnder(fixturesRoot, join(fixtureDir, "prompt.md"), `${entry.name}/prompt.md`)).text()
      : undefined;
    const descriptor = { id: entry.name, fixtureDir, artifact, source };
    const fixture = await resolveReviewFixture(fixturesRoot, descriptor);
    const artifactBytes = new Uint8Array(await Bun.file(fixture.artifactPath).arrayBuffer());
    tasks.push({
      ...descriptor,
      manifest,
      ...(reviewers === undefined ? {} : { reviewers }),
      prompt: recordedPrompt ?? reviewPrompt(artifact, manifest.review_prompt_hint, source.kind),
      stratum: artifact === "plan.md" ? "plan" : diffStratum(new TextDecoder().decode(artifactBytes)),
      contentIdentity: structuredIdentity({
        manifest,
        artifact: { name: artifact, identity: bytesIdentity(artifactBytes) },
        // A project source keeps the serialized form it had before commit
        // sources returned, so the identities of earlier review campaigns do not change.
        source: fixture.kind === "project" ? { kind: "project", contentIdentity: await directoryIdentity(fixture.projectDir) } : commitSourceIdentity(source),
        ...(fixture.kind === "commit" && fixture.basePatchPath !== undefined ? { basePatch: bytesIdentity(new Uint8Array(await Bun.file(fixture.basePatchPath).arrayBuffer())) } : {}),
        ...(recordedPrompt === undefined ? {} : { prompt: recordedPrompt }),
      }),
    });
  }
  return tasks;
}

function implementPrompt(): string {
  return `Implement all code changes requested by ${PLAN_FILE} at the root of this repository. Read that file first. Treat its statements as claims to verify against the source, and use narrow checks as you work. Do not run hidden acceptance tests. Hand off the completed work and any evidence-based plan corrections.`;
}

/** Every task, fixture and results path one benchmarked project offers. The
 *  catalog is the only holder of that layout: nothing above it recomputes a
 *  benchmark path, and no production module reaches into the bench tree. */
export interface BenchmarkCatalog {
  readonly projectRoot: string;
  readonly reviewFixturesDir: string;
  readonly implementTasksDir: string;
  /** The explorer's answer-key research tasks, one folder each. */
  readonly researchTasksDir: string;
  /** Persona definitions the production registry loads. */
  readonly personaDefinitionsDir: string;
  /** Persona definitions layered over the production ones, present only
   *  when a launch names an overlay directory. */
  readonly personaOverlayDir?: string;
  readonly researchPersonas: readonly string[];
  researchTasks(persona: string): Promise<readonly ResearchTask[]>;
  /** The review fixtures `persona` runs: the fixtures whose manifest names it
   *  in `reviewers`, or every fixture without `reviewers` when none names it. */
  reviewTasks(persona: string): Promise<readonly ReviewTask[]>;
  implementTasks(): Promise<readonly ImplementTask[]>;
  /** The committed tier of each implementer task: `implementTiersFile` maps each task id to its tier, ranked or floor,
   *  and the audit of a ranked task. It lies outside every task identity, so a tier change never makes a recorded cell
   *  stale. */
  implementTiers(): Promise<ReadonlyMap<string, CommittedTier>>;
  readonly implementTiersFile: string;
  /** The one directory every results directory of this project lives in. The
   *  run store requires each of its results directories to stay beneath it. */
  readonly resultsRoot: string;
  resultsDir(persona: string, stamp: string): string;
  /** Resolve one existing results directory by the id a launch reported (the
   *  directory name). Containment is enforced here, like every other path this
   *  catalog names. */
  resultsDirById(resultId: string): string;
  /** The tracked folder of benchmark records, one folder per persona (ARCH-DIRECTORIES-020). */
  readonly recordsRoot: string;
  /** The record file of one campaign. */
  recordsFile(persona: string, stamp: string): string;
  /** The tracked folder of results pages, one generated page per persona with records (ARCH-DIRECTORIES-023). */
  readonly tablesRoot: string;
  /** The tracked calibration data of the judged-quality judge: seeded controls, reviewer labels, and each judge's
   *  control results (ARCH-DIRECTORIES-026). */
  readonly qualityCalibrationDir: string;
}

export function createBenchmarkCatalog(projectRoot: string, options: {
  readonly personaOverlayDir?: string;
  readonly resultsRoot?: string;
} = {}): BenchmarkCatalog {
  if (!isAbsolute(projectRoot)) throw new Error(`The benchmark catalog requires an absolute project root, got "${projectRoot}"`);
  const reviewFixturesDir = containedPath(projectRoot, "bench", "ab-persona", "fixtures", "reviews");
  const implementTasksDir = containedPath(projectRoot, "bench", "tasks", "implement");
  const implementTiersFile = containedPath(implementTasksDir, "tiers.json");
  const researchTasksDir = containedPath(projectRoot, "bench", "tasks", "explorer");
  const resultsRoot = options.resultsRoot ?? containedPath(projectRoot, "bench", "ab-persona", "results");
  const recordsRoot = containedPath(projectRoot, "bench", "ab-persona", "records");
  return {
    projectRoot,
    reviewFixturesDir,
    implementTasksDir,
    researchTasksDir,
    personaDefinitionsDir: containedPath(projectRoot, "src", "workflows", "agents", "personas"),
    ...(options.personaOverlayDir === undefined ? {} : { personaOverlayDir: options.personaOverlayDir }),
    researchPersonas: Object.keys(TASKS_BY_PERSONA),
    async researchTasks(persona) {
      const tasks = TASKS_BY_PERSONA[persona];
      if (!tasks) throw new Error(`No task suite for persona "${persona}"; known: ${Object.keys(TASKS_BY_PERSONA).join(", ")}, implementer, reviewer-*`);
      const sources = [
        ...tasks.map((task) => ({ ...task, snapshot: RESEARCH_SNAPSHOT })),
        ...persona === "explorer" ? await loadResearchTasks(researchTasksDir) : [],
      ];
      const duplicate = sources.find((task, index) => sources.findIndex(({ id }) => id === task.id) !== index);
      if (duplicate) throw new Error(`Research task ${duplicate.id} is defined twice`);
      return sources.map((source) => ({ ...source, contentIdentity: structuredIdentity(source) }));
    },
    reviewTasks: async (persona) => fixturesFor(await loadReviewFixtures(reviewFixturesDir), persona),
    async implementTasks() {
      const specs = await loadImplementTasks(implementTasksDir);
      const untagged = specs.filter((spec) => !spec.checks);
      if (untagged.length > 0) throw new Error(`Every implementer task needs a checks.json; ${untagged.map(({ id }) => id).join(", ")} has none`);
      return specs.map((spec) => ({
        ...spec,
        prompt: spec.kind === "native"
          ? spec.instruction + (spec.environment === undefined ? "" : `\n\n## Native environment context\n${spec.environment}`)
          : implementPrompt(),
        timeoutMs: spec.timeoutMs ?? DEFAULT_IMPLEMENTER_TIMEOUT_MS,
      }));
    },
    implementTiersFile,
    async implementTiers() {
      try {
        return new Map(Object.entries(decodeTaskTiers(await Bun.file(implementTiersFile).json())));
      } catch (cause) {
        throw new Error(`${implementTiersFile} must map each implementer task id to its tier, ranked or floor, and an optional audit: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    },
    resultsRoot,
    resultsDir: (persona, stamp) => containedPath(resultsRoot, `${persona}-${stamp}`),
    resultsDirById: (resultId) => containedPath(resultsRoot, resultId),
    recordsRoot,
    recordsFile: (persona, stamp) => containedPath(recordsRoot, persona, `${stamp}.jsonl`),
    tablesRoot: containedPath(projectRoot, "bench", "ab-persona", "tables"),
    qualityCalibrationDir: containedPath(projectRoot, "bench", "ab-persona", "calibration", "judged-quality"),
  };
}
