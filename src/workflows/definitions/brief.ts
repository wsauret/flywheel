import { Effect, Result, Schema } from "effect";
import { readFileSync } from "node:fs";
import { isQualifiedSkillId } from "../../infra/definitions/learning/skill-id.js";
import { isBriefId } from "../../infra/definitions/workflow/workflow-identifiers.js";
import { assetFile, resolveAssetRef, type AssetLocation } from "./definition-assets.js";
import { resolveSkillBody } from "../skills/skill-references.js";
import { parseFieldRef } from "../schema/field-ref.js";
import { compileInput, compileOutput, type CompiledInput, type CompiledOutput } from "../output-contract/compile.js";
import { decodeContract, type ContractIssue, type Field, type OutputObject } from "../output-contract/grammar.js";
import { compileReassessmentOutput, type ReassessmentPayload } from "./reassessment-contract.js";
import { latestReducer } from "../reducers/registry.js";
import {
  agentRecords,
  DEFAULT_COUNTED_LIST_MAX,
  isRepeat,
  isStreamOver,
  isWhileRepeat,
  namedAgents,
  OutputRefSchema,
  outputSources,
  SkillIdSchema,
  streams,
  WORKFLOW_INPUT_SOURCE_ID,
  type AgentRecordKeys,
  type AgentRecordRef,
  type AuthoredWorkflow,
  type WorkflowDefinition,
} from "../schema/workflow-schema.js";

/** The inline procedure of one agent record. */
const BriefSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.NonEmptyString),
  dependencies: Schema.Array(SkillIdSchema).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  subagents: Schema.Array(Schema.NonEmptyString).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  output: Schema.optionalKey(OutputRefSchema),
  body: Schema.String,
});

/** The effective procedure of a brief. `body` has every `{{ref:...}}`
 *  expanded, which is the text the agent reads. `subagents` names the
 *  personas the agent may dispatch. */
interface BriefProcedure {
  readonly name: string;
  readonly description?: string;
  readonly dependencies: readonly string[];
  readonly subagents: readonly string[];
  readonly body: string;
}

/** A brief's compiled output, and whether the VM owns it. The brief of a
 *  repeat's `reassess` phase declares no output; its contract is the VM's
 *  reassessment contract, typed so the VM reads its proposal without a cast. */
export type BriefOutputRole =
  | { readonly reassesses: false; readonly output: CompiledOutput }
  | { readonly reassesses: true; readonly output: CompiledOutput<ReassessmentPayload> };

/** A brief's output role, with the counted and admitted lists of its output
 *  (refer to {@link structuralLists}), which a handoff delivered after its
 *  correction ran out salvages, and the counted lists that took
 *  {@link DEFAULT_COUNTED_LIST_MAX} at load because they declare no `max`.
 *  Only a workflow file that a chat launched by path has defaulted lists. */
type LoadedOutput = BriefOutputRole & {
  readonly countedLists: readonly string[];
  readonly admittedLists: readonly string[];
  readonly defaultedLists: readonly string[];
};

/** The list fields of one record's output that the workflow's structure
 *  reads: `counted` lists bound a worst-case count, and `admitted` lists are
 *  read by the admission of a join over this output. */
interface StructuralLists {
  readonly counted: ReadonlySet<string>;
  readonly admitted: ReadonlySet<string>;
}

const NO_STRUCTURAL_LISTS: StructuralLists = { counted: new Set(), admitted: new Set() };

/** One agent record's inline brief and compiled output. */
export type LoadedBrief = LoadedOutput & { readonly briefId: string; readonly procedure: BriefProcedure };

/** The loaded brief of every agent record of one workflow, keyed by
 *  definition id. */
export type LoadedBriefs = ReadonlyMap<string, LoadedBrief>;

const decodeBrief = Schema.decodeUnknownSync(BriefSchema, { onExcessProperty: "error", errors: "all" });

/** Where a workflow reads its files from: the workflow file's own location,
 *  or none for a definition that was never loaded from a file. */
type Origin = AssetLocation | undefined;

/** The output with {@link DEFAULT_COUNTED_LIST_MAX} as the `max` of each
 *  list of `counted` that declares none, and the name of each such list. */
function withCountedListDefaults(output: OutputObject, counted: ReadonlySet<string>) {
  const fields = { ...output.fields };
  const defaulted: string[] = [];
  for (const name of counted) {
    const field = fields[name];
    if (field?.type !== "list" || field.max !== undefined) continue;
    fields[name] = { ...field, max: DEFAULT_COUNTED_LIST_MAX };
    defaulted.push(name);
  }
  return { output: defaulted.length === 0 ? output : { ...output, fields }, defaulted };
}

function at(origin: Origin, workflow: AuthoredWorkflow): string {
  return origin ? assetFile(origin) : `workflow "${workflow.id}"`;
}

/** A contract rejection keeps its individual locations for file admission. */
export class ContractError extends Error {
  constructor(readonly where: string, readonly briefName: string | undefined, readonly issues: readonly ContractIssue[]) {
    const kind = briefName === undefined ? "input" : "output";
    super(`${where}: invalid ${kind} contract:\n${issues.map(({ keyPath, message }) => `${keyPath}: ${message}`).join("\n")}`);
  }
}

/** Read and decode one contract reference. A path names a shared `.json`
 *  contract file, resolved relative to the file that holds the key. */
function loadContract(
  ref: typeof OutputRefSchema.Type | undefined,
  origin: Origin,
  workflow: AuthoredWorkflow,
  briefName?: string,
): OutputObject {
  if (ref === undefined) return {};
  const kind = briefName === undefined ? "input" : "output";
  let source: unknown = ref;
  let where = at(origin, workflow);
  if (typeof ref === "string") {
    if (origin === undefined) throw new Error(`${where} has no file location, so it cannot read ${JSON.stringify(ref)}`);
    const location = resolveAssetRef(origin, ref);
    where = assetFile(location);
    if (!location.path.endsWith(".json")) throw new Error(`${where}: an ${kind} contract file must be a .json file`);
    try {
      source = JSON.parse(readFileSync(where, "utf8"));
    } catch (error) {
      throw new Error(`${where}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const decoded = decodeContract(source, kind);
  if (Result.isFailure(decoded)) throw new ContractError(where, briefName, decoded.failure);
  return decoded.success;
}

function expandReferences(body: string, where: string): string {
  try {
    return resolveSkillBody({ body });
  } catch (error) {
    throw new Error(`${where}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function briefId(id: string, where: string): string {
  if (!isBriefId(id)) throw new Error(`${where}: a brief id must contain dot-separated lowercase names with letters, digits, hyphens, or underscores: ${JSON.stringify(id)}`);
  return id;
}

/** The output role of one brief. The brief of a `reassess` phase gets the
 *  VM's reassessment contract for `reassessItem`, the item type of its
 *  repeat's `each` source, and must not declare an output of its own. With
 *  `defaults`, any other brief holds each list of `counted` that declares no
 *  `max` to the default. */
function outputRole(declared: OutputObject | undefined, reassessItem: Field | undefined, lists: StructuralLists, defaults: boolean): LoadedOutput {
  if (reassessItem === undefined) {
    const contract = declared ?? {};
    const { output, defaulted } = defaults ? withCountedListDefaults(contract, lists.counted) : { output: contract, defaulted: [] };
    return { reassesses: false, output: compileOutput(output), countedLists: [...lists.counted], admittedLists: [...lists.admitted], defaultedLists: defaulted };
  }
  if (declared !== undefined) throw new Error("the VM owns the output of a reassess phase; remove its output");
  return { reassesses: true, output: compileReassessmentOutput(reassessItem), countedLists: ["changes"], admittedLists: [], defaultedLists: [] };
}

type InlineBrief = AgentRecordKeys & { readonly brief: string; readonly contract: OutputObject | undefined };

/** Decode a brief's output once at its declaration, not once per consumer. */
function inlineBriefs(workflow: AuthoredWorkflow, origin: Origin, fail: (name: string, error: unknown) => void): ReadonlyMap<string, InlineBrief | undefined> {
  const inline = new Map<string, InlineBrief | undefined>();
  const declare = (name: string, keys: AgentRecordKeys): void => {
    if (keys.brief === undefined || inline.has(name)) return;
    try {
      const contract = keys.output === undefined ? undefined : loadContract(keys.output, origin, workflow, name);
      inline.set(name, { ...keys, brief: keys.brief, contract });
    } catch (error) {
      // A later declaration cannot replace the first one's failure.
      inline.set(name, undefined);
      fail(name, error);
    }
  };
  for (const entry of workflow.phases) {
    for (const phase of isRepeat(entry) ? entry.phases : [entry]) {
      declare(phase.phase, phase);
      for (const agent of namedAgents(phase)) declare(agent.agent, agent);
    }
  }
  return inline;
}

/** Load an inline brief, including reuse through an in-file `runs` name. */
function loadBrief(
  record: AgentRecordRef,
  origin: Origin,
  workflow: AuthoredWorkflow,
  inline: ReturnType<typeof inlineBriefs>,
  reassessItem: Field | undefined,
  lists: StructuralLists,
  defaults: boolean,
): LoadedBrief {
  const name = record.briefName;
  if (name === undefined) {
    if (record.kind === "named") throw new Error("states no brief, and neither does its phase; write brief or runs beside the agent or on its phase");
    throw new Error("states no brief; write brief or runs on the phase");
  }
  const definer = inline.get(name);
  if (definer !== undefined) {
    if (!isQualifiedSkillId(workflow.id)) {
      throw new Error(`${at(origin, workflow)}: workflow id cannot form a qualified brief id: ${JSON.stringify(workflow.id)}`);
    }
    const content = decodeBrief({
      name: definer.name ?? name,
      ...(definer.dependencies === undefined ? {} : { dependencies: definer.dependencies }),
      ...(definer.subagents === undefined ? {} : { subagents: definer.subagents }),
      body: definer.brief,
    });
    return {
      briefId: briefId(`${workflow.id}.${name}`, `${at(origin, workflow)} brief "${name}"`),
      procedure: {
        name: record.keys.name ?? definer.name ?? record.definitionId,
        dependencies: content.dependencies,
        subagents: content.subagents,
        body: expandReferences(content.body, at(origin, workflow)),
      },
      ...outputRole(definer.contract, reassessItem, lists, defaults),
    };
  }
  throw new Error(`runs brief "${name}", which this file does not hold; write the brief inline, or run a brief that another phase of this file states`);
}

/** The `each` source of each record of a `reassess` phase, keyed by
 *  definition id. */
function reassessSources(workflow: AuthoredWorkflow): ReadonlyMap<string, string> {
  const sources = new Map<string, string>();
  for (const entry of workflow.phases) {
    if (!isRepeat(entry) || isWhileRepeat(entry.repeat) || entry.repeat.reassess === undefined) continue;
    sources.set(entry.repeat.reassess, entry.repeat.each);
  }
  return sources;
}

/** The item type of the list field an `each` reference names: of an agent's
 *  loaded output, or of the launch input. */
function sourceItem(source: string, briefs: ReadonlyMap<string, LoadedBrief>, input: CompiledInput | null): Field {
  const ref = parseFieldRef(source);
  const fields = ref.source === WORKFLOW_INPUT_SOURCE_ID ? input?.fields : briefs.get(ref.source)?.output.fields;
  const field = fields?.find(({ key }) => key === ref.field);
  if (field?.type !== "list" || field.of === undefined) {
    throw new Error(`its each source "${source}" does not name a declared list field, so the item shape is unknown`);
  }
  return field.of;
}

/** The structural lists of each record's output, keyed by definition id.
 *  Counted: each list that a phase runs over or a repeat runs each item of,
 *  each list of a joined agent that its join counts (refer to
 *  `RegisteredReducer.countedLists`), and each list that a join's seed
 *  names. Admitted: each list of a phase's
 *  source output that the join of its stream admits (refer to
 *  `RegisteredReducer.admittedLists`). A reference or a join that does not
 *  resolve counts nothing here, because compilation refuses it where it is
 *  located. */
function structuralLists(workflow: AuthoredWorkflow): ReadonlyMap<string, StructuralLists> {
  const counted = new Map<string, Set<string>>();
  const admitted = new Map<string, Set<string>>();
  const add = (lists: Map<string, Set<string>>, definitionId: string, field: string): void => {
    lists.set(definitionId, (lists.get(definitionId) ?? new Set()).add(field));
  };
  const count = (definitionId: string, field: string): void => add(counted, definitionId, field);
  const sources = outputSources(workflow);
  const reducerLists = (reducerName: string, params: unknown, read: "countedLists" | "admittedLists"): readonly string[] => {
    const reducer = latestReducer(reducerName);
    try {
      return reducer === undefined ? [] : reducer[read](reducer.decodeParams(params));
    } catch {
      return [];
    }
  };
  // A join's seed reads a list of an earlier phase, which counts like a
  // list that a phase runs over when an agent wrote it.
  const countSeed = (reducerName: string, params: unknown): void => {
    const reducer = latestReducer(reducerName);
    let seed: string | undefined;
    try {
      seed = reducer?.seedList(reducer.decodeParams(params));
    } catch {
      return;
    }
    const dot = seed?.indexOf(".") ?? -1;
    const source = seed === undefined || dot <= 0 ? undefined : sources.get(seed.slice(0, dot));
    if (seed !== undefined && source?.kind === "agent" && source.definitionId !== undefined) count(source.definitionId, seed.slice(dot + 1));
  };
  const countJoin = (reducerName: string, params: unknown, agents: readonly string[]): void => {
    for (const field of reducerLists(reducerName, params, "countedLists")) for (const agent of agents) count(agent, field);
    countSeed(reducerName, params);
  };
  for (const stream of streams(workflow)) {
    const head = stream[0];
    const last = stream.at(-1);
    if (head?.over !== undefined && !isStreamOver(head.over)) {
      const lists = typeof head.over === "string" ? [head.over] : [head.over.first, head.over.next];
      for (const ref of lists) {
        const dot = ref.indexOf(".");
        const source = sources.get(ref.slice(0, dot));
        if (dot <= 0 || source?.kind !== "agent" || source.definitionId === undefined) continue;
        count(source.definitionId, ref.slice(dot + 1));
        if (last?.join !== undefined) for (const field of reducerLists(last.join.reducer, last.join.with, "admittedLists")) add(admitted, source.definitionId, field);
      }
    }
    if (last !== undefined) countJoin(last.join?.reducer ?? "collect", last.join?.with, [last.phase]);
  }
  for (const entry of workflow.phases) {
    if (isRepeat(entry) && !isWhileRepeat(entry.repeat)) {
      const { source: name, field } = parseFieldRef(entry.repeat.each);
      const source = sources.get(name);
      if (source?.kind === "agent" && source.definitionId !== undefined) count(source.definitionId, field);
    }
    for (const phase of isRepeat(entry) ? entry.phases : [entry]) {
      if (phase.agents !== undefined && phase.join !== undefined) countJoin(phase.join.reducer, phase.join.with, namedAgents(phase).map(({ agent }) => agent));
    }
  }
  const lists = new Map<string, StructuralLists>();
  for (const id of new Set([...counted.keys(), ...admitted.keys()])) lists.set(id, { counted: counted.get(id) ?? new Set(), admitted: admitted.get(id) ?? new Set() });
  return lists;
}

/** The loaded brief of each agent record. */
export interface BriefLoad {
  readonly briefs: LoadedBriefs;
}

/** Load the brief of every agent record of one workflow. Throws an
 *  AggregateError with one error for each record that cannot load, each
 *  with a message that names the record and the file at fault, so an author
 *  fixes every record in one edit. A reassess record whose `each` source
 *  failed does not load, because its item shape is unknown. A workflow file
 *  that a chat launched by path holds each counted list that declares no
 *  `max` to {@link DEFAULT_COUNTED_LIST_MAX}, as every load of it does, so a
 *  run that rebuilds the file from its record holds the same contracts as
 *  its launch. A named workflow declares each `max`. */
export function loadBriefs(
  workflow: AuthoredWorkflow & Pick<WorkflowDefinition, "provenance">,
  origin: Origin,
  input: CompiledInput | null = null,
): BriefLoad {
  const reassessing = reassessSources(workflow);
  const structural = structuralLists(workflow);
  const defaults = workflow.provenance.layer === "session";
  const briefs = new Map<string, LoadedBrief>();
  const failed = new Map<string, Error>();
  const fail = (name: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    failed.set(name, new Error(`Workflow "${workflow.id}" agent "${name}": ${message}`, { cause: error }));
  };
  const inline = inlineBriefs(workflow, origin, fail);
  const load = (record: AgentRecordRef, reassessSource: string | undefined): void => {
    if (record.briefName !== undefined && failed.has(record.briefName)) return;
    if (reassessSource !== undefined && failed.has(parseFieldRef(reassessSource).source)) return;
    try {
      const item = reassessSource === undefined ? undefined : sourceItem(reassessSource, briefs, input);
      const brief = loadBrief(record, origin, workflow, inline, item, structural.get(record.definitionId) ?? NO_STRUCTURAL_LISTS, defaults);
      briefs.set(record.definitionId, brief);
    } catch (error) {
      fail(record.definitionId, error);
    }
  };
  // A reassessment contract takes its item shape from its each source, so
  // every other record loads first.
  const records = [...agentRecords(workflow).values()];
  for (const record of records) if (!reassessing.has(record.definitionId)) load(record, undefined);
  for (const record of records) if (reassessing.has(record.definitionId)) load(record, reassessing.get(record.definitionId));
  if (failed.size > 0) throw new AggregateError([...failed.values()], [...failed.values()].map(({ message }) => message).join("\n"));
  return { briefs };
}

/** Load and compile the `input` contract of one workflow, or null when it
 *  declares none. A path resolves relative to the workflow file. Throws a
 *  message that names the workflow and the file at fault. */
export function loadWorkflowInputContract(
  workflow: AuthoredWorkflow,
  origin: Origin,
): CompiledInput | null {
  if (workflow.input === undefined) return null;
  try {
    return compileInput(loadContract(workflow.input, origin, workflow));
  } catch (error) {
    throw new Error(`Workflow "${workflow.id}" input: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
