import { Array as Arr, Result, Schema, SchemaIssue } from "effect";
import * as yaml from "js-yaml";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import type { AssetLocation } from "../../definitions/definition-assets.js";
import type { DefinitionProvenance } from "../../provenance/definition-provenance.js";
import { validateAuthoredKeys, validateWorkflowDefinition } from "./definition-validation.js";
import { withLoadedContent } from "../../definitions/loader.js";
import { ContractError } from "../../definitions/brief.js";
import { decodeContract } from "../../output-contract/grammar.js";
import { parseWorkflowYaml, UnsupportedWorkflowYamlError, type WorkflowYaml } from "../../../infra/parsing/yaml/workflow-yaml.js";
import { repairAuthoredDocument, type AuthoredRepair } from "../../definitions/authored-repairs.js";
import type { SkillRegistryRevision } from "../../skills/skill-schema.js";
import {
  agentLabel,
  isRepeat,
  namedAgentNodeId,
  namedAgents,
  phaseLabel,
  phaseNodeId,
  repeatLabel,
  streams,
  topNodeId,
  walkPhases,
  WorkflowFileSchema,
  type AgentRecordKeys,
  type AuthoredWorkflow,
  type PhaseLocation,
  type PhaseOrRepeat,
  type WorkflowDefinition,
  type WorkflowPhase,
} from "../../schema/workflow-schema.js";

/** One problem with one workflow file, located for its author: the file,
 *  the label of the phase, agent, or repeat at fault when one is, and the
 *  schema key path, such as `phases.1.output`. A diagnostic carries no line
 *  and no column: the author fixes the key that it names. */
export interface WorkflowFileDiagnostic {
  readonly file: string;
  readonly entry?: string;
  readonly keyPath: string;
  readonly message: string;
}

/** One diagnostic without its file: the phase, agent, or repeat, the key
 *  path, and the message. */
export function workflowDiagnosticText(diagnostic: Omit<WorkflowFileDiagnostic, "file">): string {
  return `${diagnostic.entry === undefined ? "" : `${diagnostic.entry}, `}${diagnostic.keyPath}: ${diagnostic.message}`;
}

/** One diagnostic as one line of text. */
export function renderWorkflowFileDiagnostic(diagnostic: WorkflowFileDiagnostic): string {
  return `${diagnostic.file}: ${workflowDiagnosticText(diagnostic)}`;
}

type DocumentNode = { readonly [key: string]: unknown };

function isNode(value: unknown): value is DocumentNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The label of the phase, named agent, or repeat that a key path points
 *  into, read from the parsed document, or undefined when the path is
 *  outside `phases`. */
function entryAt(document: unknown, segments: readonly (string | number)[]): string | undefined {
  const top = isNode(document) && Array.isArray(document.phases) ? document.phases : undefined;
  const topIndex = segments[0] === "phases" ? segments[1] : undefined;
  if (top === undefined || typeof topIndex !== "number") return undefined;
  let entry: unknown = top[topIndex];
  let rest = segments.slice(2);
  if (!isNode(entry)) return undefined;
  if (Array.isArray(entry.phases)) {
    const container = "repeat" in entry ? repeatLabel(topIndex)
      : typeof entry.section === "string" ? `Section "${entry.section}"` : undefined;
    const index = rest[0] === "phases" ? rest[1] : undefined;
    if (typeof index !== "number") return container;
    entry = entry.phases[index];
    rest = rest.slice(2);
    if (!isNode(entry)) return container;
  }
  const agentIndex = rest[0] === "agents" ? rest[1] : undefined;
  const agents = entry.agents;
  if (typeof agentIndex === "number" && Array.isArray(agents) && isNode(agents[agentIndex]) && typeof agents[agentIndex].agent === "string") {
    return agentLabel(agents[agentIndex].agent);
  }
  return typeof entry.phase === "string" ? phaseLabel(entry.phase) : undefined;
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

function issueDiagnostics(file: string, document: unknown, issue: SchemaIssue.Issue, prefix: readonly (string | number)[] = []): readonly WorkflowFileDiagnostic[] {
  return formatIssues(issue).issues.map(({ path, message }) => {
    const segments = [...prefix, ...(path ?? []).map((segment) => {
      const key = typeof segment === "object" ? segment.key : segment;
      return typeof key === "number" ? key : String(key);
    })];
    const entry = entryAt(document, segments);
    return {
      file,
      ...(entry === undefined ? {} : { entry }),
      keyPath: segments.length === 0 ? "(root)" : segments.join("."),
      message,
    };
  });
}

const decodeStrictly = <S extends Schema.Decoder<unknown>>(schema: S) => Schema.decodeUnknownResult(schema, { onExcessProperty: "error", errors: "all" });

/** Replace only the structural errors of a nested repeat. A
 *  repeat's body decodes each element as a phase, so a nested repeat
 *  otherwise reads as a phase with unknown keys and no id. */
function nestedRepeats(file: string, document: unknown, diagnostics: readonly WorkflowFileDiagnostic[]): readonly WorkflowFileDiagnostic[] {
  const top: readonly unknown[] = isNode(document) && Array.isArray(document.phases) ? document.phases : [];
  const nested = top.flatMap((entry, index) => {
    const body: readonly unknown[] = isNode(entry) && "repeat" in entry && Array.isArray(entry.phases) ? entry.phases : [];
    return body.flatMap((child, at) => isNode(child) && "repeat" in child ? [`phases.${index}.phases.${at}`] : []);
  });
  if (nested.length === 0) return diagnostics;
  return [
    ...diagnostics.filter(({ keyPath }) => !nested.some((at) => keyPath === `${at}.repeat` || keyPath === `${at}.phases` || keyPath === `${at}.phase`)),
    ...nested.map((keyPath) => ({ file, keyPath, message: "is a repeat inside a repeat, which a workflow cannot hold; put its phases in the outer repeat's phases, or move it to its own place after the outer repeat" })),
  ];
}

/** Where each phase, named agent, and repeat of one workflow is: its key
 *  path by its label, by its agent record id, and by the node id that
 *  compile gives it. Validation and verification name a place by its label,
 *  its record id, or its node id, and a diagnostic names the label and the
 *  key path. */
export interface WorkflowPhaseLocations {
  readonly byLabel: ReadonlyMap<string, string>;
  readonly byRecord: ReadonlyMap<string, { readonly label: string; readonly keyPath: string }>;
  readonly byNodeId: ReadonlyMap<string, { readonly label: string; readonly keyPath: string }>;
}

// Keep authored positions for diagnostics, never in execution ids or saved records.
const sourcePositions = new WeakMap<PhaseOrRepeat, { topIndex: number; member?: number }>();

function normalizeFile(file: typeof WorkflowFileSchema.Type): AuthoredWorkflow {
  const phases = Arr.flatMap(file.phases, (entry, topIndex): AuthoredWorkflow["phases"] => {
    if (!("section" in entry)) {
      sourcePositions.set(entry, { topIndex });
      return [entry];
    }
    return Arr.map(entry.phases, (phase, member) => {
      const normalized = { ...phase, section: entry.section };
      sourcePositions.set(normalized, { topIndex, member });
      return normalized;
    });
  });
  return { ...file, phases };
}

/** The authored file path of a phase, independent of its execution index. */
export function phasePath(phase: WorkflowPhase, location: PhaseLocation): string {
  const source = sourcePositions.get(location.repeat?.entry ?? phase);
  const top = `phases.${source?.topIndex ?? location.topIndex}`;
  const member = location.repeat === undefined ? source?.member : location.index;
  return member === undefined ? top : `${top}.phases.${member}`;
}

export function workflowPhaseLocations(workflow: Pick<WorkflowDefinition, "id" | "phases">): WorkflowPhaseLocations {
  const byLabel = new Map<string, string>();
  const byRecord = new Map<string, { label: string; keyPath: string }>();
  const byNodeId = new Map<string, { label: string; keyPath: string }>();
  const heads = new Map<WorkflowPhase, WorkflowPhase>();
  for (const stream of streams(workflow)) for (const phase of stream) if (stream[0] !== undefined) heads.set(phase, stream[0]);
  const place = (label: string, keyPath: string, nodeId: string | undefined, recordId?: string): void => {
    if (!byLabel.has(label)) byLabel.set(label, keyPath);
    if (recordId !== undefined && !byRecord.has(recordId)) byRecord.set(recordId, { label, keyPath });
    if (nodeId !== undefined && !byNodeId.has(nodeId)) byNodeId.set(nodeId, { label, keyPath });
  };
  for (const [topIndex, entry] of workflow.phases.entries()) {
    if (!isRepeat(entry)) continue;
    const authored = sourcePositions.get(entry)?.topIndex ?? topIndex;
    const keyPath = `phases.${authored}`;
    byLabel.set(repeatLabel(topIndex), keyPath);
    byNodeId.set(topNodeId(workflow.id, topIndex), { label: repeatLabel(authored), keyPath });
  }
  walkPhases(workflow.phases, (phase, location) => {
    const keyPath = phasePath(phase, location);
    // A stream phase after its first compiles to no node of its own: the
    // list node of its stream holds its agents.
    const head = heads.get(phase);
    const nodeId = head === undefined || head === phase ? phaseNodeId(workflow.id, location) : undefined;
    place(location.label, keyPath, nodeId, phase.agents === undefined ? phase.phase : undefined);
    for (const [index, { agent }] of namedAgents(phase).entries()) {
      place(agentLabel(agent), `${keyPath}.agents.${index}`, nodeId === undefined ? undefined : namedAgentNodeId(nodeId, index), agent);
    }
  });
  return { byLabel, byRecord, byNodeId };
}

/** The keys that a message may name right after its label, each located
 *  under the place that the label names. */
const LOCATED_KEYS = new Set(["over", "if", "reads", "join", "votes", "label", "agents", "runs", "brief", "persona", "model", "effort", "writes", "retry", "output", "dependencies", "subagents"]);
const REPEAT_KEYS = new Set(["while", "each", "reassess", "max", "stuck"]);

/** The key path of `place` with the key that `rest` names first, when it
 *  names one, such as `phases.2.reads`. */
function keyOf(place: string, rest: string, repeat: boolean): string {
  const key = /^([a-z_]+)[ .:]/u.exec(rest)?.[1];
  if (key === undefined) return place;
  if (repeat) return REPEAT_KEYS.has(key) ? `${place}.repeat.${key}` : place;
  return LOCATED_KEYS.has(key) ? `${place}.${key}` : place;
}

/** The key path and the text of a message about one place. A message that
 *  starts with a key path inside the place's record, as in
 *  `writes.0.supersedes: ...`, is located at that key path and loses the
 *  prefix. */
function locatedAt(file: string, entry: string, place: string, rest: string, repeat: boolean): WorkflowFileDiagnostic {
  const nested = repeat ? undefined : /^([a-z_]+(?:\.(?:\d+\.)?[a-z_]+)+): ([\s\S]*)$/u.exec(rest);
  if (nested?.[1] !== undefined && nested[2] !== undefined && LOCATED_KEYS.has(nested[1].split(".")[0] ?? "")) {
    return { file, entry, keyPath: `${place}.${nested[1]}`, message: nested[2] };
  }
  return { file, entry, keyPath: keyOf(place, rest, repeat), message: rest };
}

/** Locate one message that brief loading or semantic validation wrote. A
 *  message that names a phase, an agent, a repeat, an agent record, or the
 *  input keeps that location; any other message is located at the root of
 *  the file. */
function locatedMessage(file: string, message: string, locations: WorkflowPhaseLocations): WorkflowFileDiagnostic {
  const input = /^Workflow "[^"]*" input: ([\s\S]*)$/u.exec(message);
  if (input?.[1] !== undefined) return { file, keyPath: "input", message: input[1] };
  // Brief loading and agent policy name the agent record.
  const record = /^Workflow "[^"]*" agent "([^"]+)":? ([\s\S]*)$/u.exec(message) ?? /^Agent "([^"]+)" ([\s\S]*)$/u.exec(message);
  if (record?.[1] !== undefined && record[2] !== undefined) {
    const at = locations.byRecord.get(record[1]);
    if (at !== undefined) return locatedAt(file, at.label, at.keyPath, record[2], false);
  }
  // Validation and compilation name the workflow before the place, as in
  // `Workflow "review": Phase "fix" reads names "plan", ...`.
  const unprefixed = /^Workflow "[^"]*": ([\s\S]*)$/u.exec(message)?.[1] ?? message;
  const place = /^((?:Phase|Agent) "[^"]+"|Repeat \d+) ([\s\S]*)$/u.exec(unprefixed);
  if (place?.[1] !== undefined && place[2] !== undefined) {
    const keyPath = locations.byLabel.get(place[1]);
    if (keyPath !== undefined) {
      const repeat = place[1].startsWith("Repeat ");
      const label = repeat ? repeatLabel(Number(keyPath.slice("phases.".length))) : place[1];
      return locatedAt(file, label, keyPath, place[2], repeat);
    }
  }
  return { file, keyPath: "(root)", message };
}

/** A file that decoded. */
export interface DecodedWorkflowFile {
  readonly definition: AuthoredWorkflow;
  /** Each mistake with one reading that the reader repaired (refer to
   *  `authored-repairs.ts`), and each line whose indentation the YAML parse
   *  raised. */
  readonly repairs: readonly AuthoredRepair[];
}

export type WorkflowFileDecode =
  | ({ readonly ok: true } & DecodedWorkflowFile)
  | {
    readonly ok: false;
    readonly diagnostics: readonly WorkflowFileDiagnostic[];
    /** A definition to judge, not run, when only excess keys prevented decoding. */
    readonly recovered?: DecodedWorkflowFile;
  };

/** A YAML syntax error as the author fixes it: where it is, and why. A
 *  colon followed by a space in a flow mapping has more than one reading,
 *  so the reader cannot repair it, and the message names the fix. */
function yamlErrorMessage(error: unknown): string {
  if (error instanceof UnsupportedWorkflowYamlError) return error.message;
  if (!(error instanceof yaml.YAMLException)) return `The file is not valid YAML: ${errorMessage(error)}`;
  const at = error.mark === undefined ? "" : ` at line ${error.mark.line + 1}, column ${error.mark.column + 1}`;
  const remedy = error.reason.includes("flow") ? "; quote a text value in a { } flow mapping that holds a comma or a colon" : "";
  return `The file is not valid YAML${at}: ${error.reason}${remedy}`;
}

/** Parse, repair, and strictly decode the text of one workflow file. Every
 *  decode issue is located (refer to {@link WorkflowFileDiagnostic}). Excess
 *  keys still refuse the file, but a definition without those keys lets later
 *  checks report their problems. */
export function decodeWorkflowFile(input: { readonly file: string; readonly content: string }): WorkflowFileDecode {
  const { file } = input;
  let parsed: WorkflowYaml;
  try {
    parsed = parseWorkflowYaml(input.content);
  } catch (error) {
    return { ok: false, diagnostics: [{ file, keyPath: "(root)", message: yamlErrorMessage(error) }] };
  }
  const repaired = repairAuthoredDocument(parsed);
  const { document } = repaired;
  const repairs = [
    ...parsed.raisedLines.map((line) => ({
      keyPath: "(root)",
      message: `line ${line} continues a flow collection or quoted text with less indentation than its key, so Flywheel read it as indented deeper; indent the line past its key`,
    })),
    ...repaired.repairs,
  ];
  const decoded = decodeStrictly(WorkflowFileSchema)(document);
  if (Result.isSuccess(decoded)) return { ok: true, definition: normalizeFile(decoded.success), repairs };
  const diagnostics = nestedRepeats(file, document, issueDiagnostics(file, document, decoded.failure.issue));
  const recovered = Schema.decodeUnknownResult(WorkflowFileSchema, { onExcessProperty: "ignore", errors: "all" })(document);
  // A shape defect is not an excess key, so later checks have no definition.
  return { ok: false, diagnostics, ...(Result.isSuccess(recovered) ? { recovered: { definition: normalizeFile(recovered.success), repairs } } : {}) };
}

export type WorkflowFileLoad =
  | { readonly ok: true; readonly workflow: WorkflowDefinition }
  /** `id` is the id the file declares, when the file decoded far enough to
   *  declare one. `loaded` is the workflow whose briefs loaded when only
   *  semantic validation refused it, so a reader can still judge what each
   *  agent asks for. */
  | { readonly ok: false; readonly id?: string; readonly loaded?: WorkflowDefinition; readonly diagnostics: readonly WorkflowFileDiagnostic[] };

/** Load the briefs of one decoded file and judge it as the registry judges
 *  a candidate: its briefs, contracts, and input contract load once, and
 *  semantic validation, structural admission among it, runs against
 *  `skills`. `location` resolves contract paths when the verifier reads a file. */
export function loadDecodedWorkflow(input: {
  readonly file: string;
  readonly decoded: DecodedWorkflowFile;
  readonly location: AssetLocation | undefined;
  readonly provenance: DefinitionProvenance;
  readonly skills: SkillRegistryRevision;
}): WorkflowFileLoad {
  const { file, decoded: { definition } } = input;
  const locations = workflowPhaseLocations(definition);
  // Brief loading checks the first declaration of each name. Only file
  // admission checks outputs beside a reused brief or a duplicate declaration.
  const declarations = new Map<string, { entry: string; prefix: string }>();
  const misplaced: WorkflowFileDiagnostic[] = [];
  const checkOutput = (name: string, entry: string, path: string, keys: AgentRecordKeys): void => {
    const prefix = `${path}.output`;
    if (keys.brief !== undefined && !declarations.has(name)) {
      declarations.set(name, { entry, prefix });
      return;
    }
    if (typeof keys.output !== "object") return;
    const result = decodeContract(keys.output, "output");
    if (Result.isSuccess(result)) return;
    for (const { keyPath, message } of result.failure) {
      misplaced.push({ file, entry, keyPath: keyPath === "(root)" ? prefix : `${prefix}.${keyPath}`, message });
    }
  };
  walkPhases(definition.phases, (phase, location) => {
    const path = phasePath(phase, location);
    checkOutput(phase.phase, location.label, path, phase);
    for (const [index, agent] of namedAgents(phase).entries()) {
      checkOutput(agent.agent, agentLabel(agent.agent), `${path}.agents.${index}`, agent);
    }
  });
  let workflow: WorkflowDefinition;
  try {
    workflow = withLoadedContent(definition, { location: input.location, provenance: input.provenance });
  } catch (error) {
    const failures = error instanceof AggregateError ? error.errors : [error];
    const diagnostics = failures.flatMap((failure: unknown) => {
      const cause = failure instanceof Error ? failure.cause : undefined;
      if (!(cause instanceof ContractError)) return [locatedMessage(file, errorMessage(failure), locations)];
      // A reused brief owns the output, not the agent that runs it.
      const declaration = cause.briefName === undefined ? undefined : declarations.get(cause.briefName);
      const prefix = declaration?.prefix ?? "input";
      return cause.issues.map(({ keyPath, message }) => ({
        file,
        ...(declaration === undefined ? {} : { entry: declaration.entry }),
        keyPath: keyPath === "(root)" ? prefix : `${prefix}.${keyPath}`,
        message: `${cause.where}: ${message}`,
      }));
    });
    if (failures.some((failure: unknown) => failure instanceof Error && failure.cause instanceof ContractError)) {
      validateAuthoredKeys({ ...definition, provenance: input.provenance }, (message) => diagnostics.push(locatedMessage(file, message, locations)));
    }
    return { ok: false, id: definition.id, diagnostics: [...diagnostics, ...misplaced] };
  }
  const semantic = validateWorkflowDefinition(workflow, input.skills);
  if (semantic.length > 0 || misplaced.length > 0) {
    return { ok: false, id: definition.id, loaded: workflow, diagnostics: [...semantic.map(({ message }) => locatedMessage(file, message, locations)), ...misplaced] };
  }
  return { ok: true, workflow };
}

/** The one-file pipeline of `flywheel workflow verify <file>`: decode the
 *  text of one workflow file, then load and judge it with `provenance`. A
 *  path launch runs the same two passes, {@link decodeWorkflowFile} and
 *  {@link loadDecodedWorkflow}, and adds its own refusals between and after
 *  them (`path-workflow.ts`). So a file that verifies here can still be
 *  refused as a launch. The layer decides the rules: a registered layer
 *  needs each counted list to declare `max` and each list that a phase runs
 *  over to declare `unique`, and the `session` layer gives the defaults of
 *  a launch. */
export function loadWorkflowFile(input: {
  readonly file: string;
  readonly content: string;
  readonly location: AssetLocation | undefined;
  readonly provenance: Omit<DefinitionProvenance, "id">;
  readonly skills: SkillRegistryRevision;
}): WorkflowFileLoad {
  const decoded = decodeWorkflowFile(input);
  if (!decoded.ok) {
    if (!decoded.recovered) return decoded;
    const loaded = loadDecodedWorkflow({ ...input, decoded: decoded.recovered, provenance: { ...input.provenance, id: decoded.recovered.definition.id } });
    return {
      ok: false,
      id: decoded.recovered.definition.id,
      ...(loaded.ok ? { loaded: loaded.workflow } : loaded.loaded ? { loaded: loaded.loaded } : {}),
      diagnostics: [...decoded.diagnostics, ...(loaded.ok ? [] : loaded.diagnostics)],
    };
  }
  return loadDecodedWorkflow({ ...input, decoded, provenance: { ...input.provenance, id: decoded.definition.id } });
}
