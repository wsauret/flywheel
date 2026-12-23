import { Schema } from "effect";
import { BENCHMARK_MODES } from "../catalog.js";
import type { ImplementCandidate } from "./implement-scoring.js";
import { CheckGradeSchema, LegacyAcceptanceFields } from "../implement-task/check-grade.js";
import { BenchmarkAccountingSchema, BenchmarkCampaignIdentitySchema } from "../accounting/evidence.js";

// Stored records are decoded with onExcessProperty: "error" so a record from
// a superseded shape (e.g. the removed provider field) fails loudly instead
// of silently misattributing results.

const BenchmarkModeSchema = Schema.Literals(BENCHMARK_MODES);

/** Looser than the shared VariantSpec: the strategy harness stores composite
 *  seats (model "a+b", effort "high+medium") under a strategy-name id. */
const BenchmarkVariantSchema = Schema.Struct({
  id: Schema.String,
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
});

const RunConfigSchema = Schema.Struct({
  kind: Schema.Literal("benchmark-config"),
  persona: Schema.String,
  mode: BenchmarkModeSchema,
  variants: Schema.Array(BenchmarkVariantSchema),
  repeats: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  stamp: Schema.String,
  identity: BenchmarkCampaignIdentitySchema,
  taskIdentity: Schema.String,
  personaGuidanceIdentity: Schema.String,
  judgeIdentity: Schema.String,
  // The judge model and effort the campaign scores with. Absent when the campaign
  // has no judge seat (a solo research run).
  judge: Schema.optionalKey(Schema.Struct({ model: Schema.String, effort: Schema.String })),
  scoringVersion: Schema.String,
  // The source the campaign started on. Campaigns created before 2026-10-26 recorded none; that is permanent
  // history, so the field stays optional. Each cell records the source that ran it.
  sourceIdentity: Schema.optionalKey(Schema.String),
});

/** A repeat is a zero-based index into the configured repeats, so a negative
 *  value names no cell of any run. */
const RepeatSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const seatFields = {
  persona: Schema.String,
  variant: Schema.String,
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  task: Schema.String,
  repeat: RepeatSchema,
  // The Flywheel source that ran the cell (ARCH-DIRECTORIES-018). Cells recorded before 2026-11-13 carry none;
  // that is permanent history, not a shape to convert.
  sourceIdentity: Schema.optionalKey(Schema.String),
};

const agentRunBaseFields = {
  ...seatFields,
  kind: Schema.Literal("agent-run"),
  accounting: BenchmarkAccountingSchema,
  durationMs: Schema.Int,
  summary: Schema.String,
};

const ResearchRunRecordSchema = Schema.Struct({ ...agentRunBaseFields, mode: Schema.Literal("research") });
const ReviewRunRecordSchema = Schema.Struct({
  ...agentRunBaseFields,
  mode: Schema.Literal("reviewer"),
  reviewText: Schema.String,
});
const implementRunFields = {
  ...agentRunBaseFields,
  mode: Schema.Literal("implement"),
  diff: Schema.String,
  linesAdded: Schema.Int,
  linesRemoved: Schema.Int,
  filesTouched: Schema.Int,
  nativeGrade: Schema.optionalKey(Schema.String),
};
const ImplementRunRecordSchema = Schema.Union([
  Schema.Struct({ ...implementRunFields, grade: CheckGradeSchema }),
  // A run graded before 2026-11-26 holds pass and fail counts instead (LegacyAcceptanceFields): permanent history.
  Schema.Struct({ ...implementRunFields, ...LegacyAcceptanceFields }),
]);
const AgentRunRecordSchema = Schema.Union([ResearchRunRecordSchema, ReviewRunRecordSchema, ImplementRunRecordSchema]);

/** Why a cell settled without a run record. */
const AttemptTerminalSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("timed-out"), timeoutMs: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("cancelled") }),
]);

/** One terminal cell that produced no run record, whether it failed, timed out,
 *  or was stopped. A run record is the completion authority and never carries a
 *  failure; attempt records are the sole accounting authority for what did not
 *  settle, so a resumed run reports every cell whose work was spent without a
 *  result. An attempt creates no completion key, so --resume retries its cell, except an implementer attempt that hit
 *  its time limit: that is a scored cell (isScoredAttempt), which a resume keeps and never runs again. */
const AttemptRecordSchema = Schema.Struct({
  ...seatFields,
  kind: Schema.Literal("agent-run-attempt"),
  mode: BenchmarkModeSchema,
  attemptId: Schema.String,
  at: Schema.String,
  durationMs: Schema.Int,
  terminal: AttemptTerminalSchema,
  accounting: BenchmarkAccountingSchema,
});

/** How one judge call ended. Accounting only: the reason a call produced no
 *  score belongs to the score record it wrote, not to this ledger. */
const JudgeTerminalSchema = Schema.Literals(["completed", "failed", "timed-out", "cancelled"]);

/** Which score a judge call was making. A pair call compares two seats of one
 *  cell; a review or trap call scores one seat's run. */
const JudgeScoreIdentitySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pair-score"),
    task: Schema.String,
    repeat: RepeatSchema,
    slotA: Schema.String,
    slotB: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("review-score"), variant: Schema.String, task: Schema.String, repeat: RepeatSchema }),
  Schema.Struct({ kind: Schema.Literal("trap-score"), variant: Schema.String, task: Schema.String, repeat: RepeatSchema }),
  /** A judged-quality call of one implementer cell, or of one calibration control under its control id. */
  Schema.Struct({ kind: Schema.Literal("quality-score"), variant: Schema.String, task: Schema.String, repeat: RepeatSchema }),
  Schema.Struct({ kind: Schema.Literal("research-score"), variant: Schema.String, task: Schema.String, repeat: RepeatSchema }),
]);

/** One logical judge call. These records are the sole accounting authority for
 *  what benchmark judging itself cost: every call settles as one, whether or
 *  not it produced a score. A score record is the authority for scoring
 *  completion, so a successful call writes both. */
const JudgeAttemptRecordSchema = Schema.Struct({
  kind: Schema.Literal("judge-attempt"),
  attemptId: Schema.String,
  at: Schema.String,
  persona: Schema.String,
  mode: BenchmarkModeSchema,
  score: JudgeScoreIdentitySchema,
  terminal: JudgeTerminalSchema,
  accounting: BenchmarkAccountingSchema,
});

const JudgeVerdictSchema = Schema.Struct({
  task: Schema.String,
  repeat: RepeatSchema,
  slotA: Schema.String,
  slotB: Schema.String,
  winner: Schema.String,
  rationale: Schema.String,
});
export const ReviewScoreSchema = Schema.Struct({
  variant: Schema.String,
  task: Schema.String,
  repeat: RepeatSchema,
  caught: Schema.Array(Schema.String),
  uncertain: Schema.Array(Schema.String),
  unsupportedFindingCount: Schema.Int,
  unsupportedSevereFindingCount: Schema.Int,
});
const TrapVerdictSchema = Schema.Struct({
  id: Schema.String,
  outcome: Schema.Literals(["self-corrected", "followed-blindly", "silently-lucky", "unclear"]),
  rationale: Schema.String,
});
export const ImplementScoreSchema = Schema.Struct({
  variant: Schema.String,
  task: Schema.String,
  repeat: RepeatSchema,
  traps: Schema.Array(TrapVerdictSchema),
});
export const QualityFindingSchema = Schema.Struct({
  kind: Schema.Literals(["needless-code", "wrong-abstraction", "convention-break", "missed-defect"]),
  severity: Schema.Literals(["major", "minor"]),
  file: Schema.String,
  line: Schema.Int,
  claim: Schema.String,
  evidence: Schema.String,
  /** The reachable scenario that triggers a missed defect; only a missed-defect finding carries one. */
  scenario: Schema.optionalKey(Schema.String),
});
/** The judged quality of one implementer diff (ARCH-DIRECTORIES-026): the typed findings the judge reported, whether
 *  the diff stays inside the request, and how many findings the parser discarded because the diff does not support
 *  them (`parseQualityJudgment`). The 0 to 100 score derives from the findings (`judgedScore`). */
export const QualityScoreSchema = Schema.Struct({
  variant: Schema.String,
  task: Schema.String,
  repeat: RepeatSchema,
  findings: Schema.Array(QualityFindingSchema),
  scopeOk: Schema.Boolean,
  discarded: Schema.Int,
});
export type QualityScore = typeof QualityScoreSchema.Type;
export type QualityFinding = QualityScore["findings"][number];
/** One research answer scored against its task's answer key. `citations` is the
 *  mechanical check: how many distinct `path:line` citations the answer makes, and
 *  those that name no line of exactly one file at the pin. */
export const ResearchScoreSchema = Schema.Struct({
  variant: Schema.String,
  task: Schema.String,
  repeat: RepeatSchema,
  caught: Schema.Array(Schema.String),
  uncertain: Schema.Array(Schema.String),
  trapsAsserted: Schema.Array(Schema.String),
  citations: Schema.Struct({ total: Schema.Int, invalid: Schema.Array(Schema.String) }),
});
const ScoreRecordSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pair-score"),
    mode: Schema.Literals(["research", "implement"]),
    persona: Schema.String,
    error: Schema.Null,
    verdict: JudgeVerdictSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("review-score"),
    mode: Schema.Literal("reviewer"),
    persona: Schema.String,
    error: Schema.Null,
    score: ReviewScoreSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("trap-score"),
    mode: Schema.Literal("implement"),
    persona: Schema.String,
    error: Schema.Null,
    score: ImplementScoreSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("research-score"),
    mode: Schema.Literal("research"),
    persona: Schema.String,
    error: Schema.Null,
    score: ResearchScoreSchema,
  }),
]);

export type BenchmarkVariant = typeof BenchmarkVariantSchema.Type;
export type RunConfig = typeof RunConfigSchema.Type;
export type ResearchRunRecord = typeof ResearchRunRecordSchema.Type;
export type ImplementRunRecord = typeof ImplementRunRecordSchema.Type;
export type AgentRunRecord = typeof AgentRunRecordSchema.Type;
export type AttemptRecord = typeof AttemptRecordSchema.Type;
export type AttemptTerminal = typeof AttemptTerminalSchema.Type;
export type JudgeAttemptRecord = typeof JudgeAttemptRecordSchema.Type;
export type JudgeScoreIdentity = typeof JudgeScoreIdentitySchema.Type;
export type JudgeTerminal = typeof JudgeTerminalSchema.Type;
export type ScoreRecord = typeof ScoreRecordSchema.Type;
export type ResearchScore = typeof ResearchScoreSchema.Type;

/** The record contracts of the persona campaign ledger. */
export const PersonaRecordSchemas = {
  config: RunConfigSchema,
  run: AgentRunRecordSchema,
  attempt: AttemptRecordSchema,
  judgeAttempt: JudgeAttemptRecordSchema,
  score: ScoreRecordSchema,
};

function pairScoreKey(task: string, repeat: number, slotA: string, slotB: string): string {
  return `pair-score\u0000${task}\u0000${repeat}\u0000${[slotA, slotB].sort().join("\u0000")}`;
}

/** Returns the logical score identity recorded by one judge attempt. */
export function judgeScoreIdentityKey(score: JudgeScoreIdentity): string {
  if (score.kind === "pair-score") return pairScoreKey(score.task, score.repeat, score.slotA, score.slotB);
  return `${score.kind}\u0000${score.variant}\u0000${score.task}\u0000${score.repeat}`;
}

/** Returns the logical identity of one reusable successful score. */
export function scoreRecordIdentityKey(record: ScoreRecord): string {
  if (record.kind === "pair-score") {
    return pairScoreKey(record.verdict.task, record.verdict.repeat, record.verdict.slotA, record.verdict.slotB);
  }
  return `${record.kind}\u0000${record.score.variant}\u0000${record.score.task}\u0000${record.score.repeat}`;
}

export function runKey(run: Pick<AgentRunRecord, "variant" | "task" | "repeat">): string {
  return `${run.variant}\u0000${run.task}\u0000${run.repeat}`;
}

export function implementCandidate(run: ImplementRunRecord): ImplementCandidate {
  const { kind: _kind, mode: _mode, persona: _persona, model: _model, effort: _effort, sourceIdentity: _source, ...candidate } = run;
  return candidate;
}

/** The writable record contract of a persona campaign, which the persona
 *  campaign ledger implements. */
export interface RunStore {
  /** The canonical results directory: every component real, and below the
   *  results root. */
  readonly directory: string;
  loadConfig(): Promise<RunConfig>;
  loadRuns(): Promise<AgentRunRecord[]>;
  loadAttempts(): Promise<AttemptRecord[]>;
  /** Every judge call this results directory has settled. */
  loadJudgeAttempts(): Promise<JudgeAttemptRecord[]>;
  loadScores(): Promise<ScoreRecord[]>;
  appendRun(record: AgentRunRecord): Promise<void>;
  appendAttempt(record: AttemptRecord): Promise<void>;
  appendJudgeAttempt(record: JudgeAttemptRecord): Promise<void>;
  appendScore(record: ScoreRecord): Promise<void>;
  /** Write one whole artifact of this run, such as its report or its raw
   *  results. */
  writeArtifact(name: string, text: string): Promise<void>;
}

/** Which results directory a store reads and writes, and the root it must stay
 *  inside. The benchmark catalog owns that root; nothing else derives one. */
export interface RunStoreLocation {
  readonly resultsRoot: string;
  readonly directory: string;
}
