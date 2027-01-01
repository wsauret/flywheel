import { readJsonValue } from "../../../../infra/providers/llm/json-parse.js";
import { isRecord, type UnknownRecord } from "../../../../infra/guards/record.js";
import { acceptAgentOutput, type OutputAcceptance } from "../../../../workflows/output-contract/accept.js";
import { objectJsonSchema, type CompiledOutput, type JsonSchema } from "../../../../workflows/output-contract/compile.js";
import { resolveQuotes, type ReadCommandEvidence, type ReadToolResults } from "../../../../workflows/output-contract/evidence.js";
import { withoutEmptyOptionals } from "../../../../workflows/output-contract/leniency.js";
import type { OutputIssue } from "../../../../workflows/output-contract/paths.js";
import { coerceToolInput } from "../input/coerce-input.js";
import { executionEnvironmentOf, LOCAL_ENVIRONMENT } from "../environment/local-environment.js";
import type { ToolContext } from "../types.js";

/** What one handoff call can reach when it accepts a submission. */
interface HandoffAcceptContext extends Pick<ToolContext, "spawnOwned" | "signal" | "executionEnvironment" | "sessionId" | "repositoryObservers"> {
  readonly executionCwd: string;
  readonly readCommandEvidence?: ReadCommandEvidence;
  readonly readToolResults?: ReadToolResults;
  /** The submitting agent's scratchpad, which holds a `submit: file` output. */
  readonly scratchDir?: string;
  /** This handoff landed the agent's work copy, so an artifact in the work tree counts only where the landing put it. */
  readonly landed?: true;
}

/** The handoff tool's contract. Orchestration owns this type because only
 *  runtime tool wiring consumes it; workflows/ never sees it. */
export interface HandoffToolSchema {
  /** A workflow attempt keeps its accepted output with the successful
   *  tool result until workflow control can consume it. */
  readonly attemptId?: string;
  /** The provider tool input schema. Its root is one `type: "object"`, and
   *  its `required` keys are checked before anything else runs. */
  readonly input: JsonSchema;
  /** Turns a submission into the stored payload, or into one report of every
   *  problem. Absent for a handoff that has no output contract, such as a
   *  subagent's result, which is accepted as submitted. */
  readonly accept?: (submission: UnknownRecord, context: HandoffAcceptContext) => Promise<OutputAcceptance>;
}

/** A handoff that the tool refused: the submission after every repair the
 *  tool made, and every problem that remains. `payload` is absent when a
 *  `submit: file` output could not be read. */
export interface HandoffRejection {
  readonly payload?: UnknownRecord;
  readonly issues: readonly OutputIssue[];
}

/** A refused handoff as its owner delivers it when the agent's handoff
 *  correction runs out, so a formatting error never throws the work away. */
export interface DeliveredHandoff {
  readonly payload: UnknownRecord;
  readonly issues: readonly OutputIssue[];
}

/** The refused handoffs of one run, which its owner keeps. */
export interface RefusedHandoff {
  /** Keeps `rejection` as the latest refusal, unless it holds no payload
   *  and an earlier one does: a submission that could be read holds more
   *  of the agent's work than a file that could not. */
  readonly record: (rejection: HandoffRejection) => void;
  /** The handoff to deliver, or undefined when the tool refused none. A
   *  refusal with no payload delivers an empty payload, and its issues name
   *  the file that could not be read. */
  readonly delivered: () => DeliveredHandoff | undefined;
}

export function createRefusedHandoff(): RefusedHandoff {
  let latest: HandoffRejection | undefined;
  return {
    record(rejection) {
      if (rejection.payload !== undefined || latest?.payload === undefined) latest = rejection;
    },
    delivered: () => latest === undefined ? undefined : { payload: latest.payload ?? {}, issues: latest.issues },
  };
}

/** A list value as delivery reads it: a list sent as one object, or as JSON
 *  text that holds one object or a list, becomes a list. Undefined for any
 *  other value, which stays as it is. */
function asList(value: unknown): readonly unknown[] | undefined {
  const parsed = typeof value === "string" ? readJsonValue(value)?.value : value;
  if (isRecord(parsed)) return [parsed];
  return Array.isArray(parsed) ? parsed : undefined;
}

/** A refused payload with every repair whose meaning is clear, which a
 *  delivery can use but the strict correction does not make: a list sent as
 *  one item or as JSON text becomes a list, each value converts as the
 *  dispatcher converts a tool argument (numeric text, JSON text, a scalar
 *  for a list of scalars), and each empty optional string is absent. A
 *  `submit: file` output, which the dispatcher never converts, gets the
 *  same repairs. Quotes resolve again on the repaired shape, so a quote in
 *  a list that a repair made is resolved too. */
async function deliverablePayload(output: CompiledOutput, payload: UnknownRecord, readToolResults: ReadToolResults | undefined): Promise<UnknownRecord> {
  const listed = Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, output.payloadFields[key]?.type === "list" ? asList(value) ?? value : value]));
  const converted = coerceToolInput(listed, objectJsonSchema(output.payloadFields));
  return await resolveQuotes(output.payloadFields, withoutEmptyOptionals(output.payloadFields, converted).payload, readToolResults);
}

/** How a handoff looks for the artifacts that it names. The parent and later agents read a file of the work tree on the
 *  project's computer, and not every file of a work copy lands (PI-CLOUD-011). Any other path stays where the agent works. */
function artifactPaths(context: HandoffAcceptContext) {
  const environment = executionEnvironmentOf(context);
  const copy = context.landed ? environment.workCopy : undefined;
  /** The files that only the copy has. */
  const leftInCopy: string[] = [];
  const pathExists = copy === undefined ? environment.files.pathExists : async (path: string): Promise<boolean> => {
    if (!copy.holds(await environment.mutationPath(path))) return environment.files.pathExists(path);
    if (await LOCAL_ENVIRONMENT.files.pathExists(path)) return true;
    if (await environment.files.pathExists(path)) leftInCopy.push(path);
    return false;
  };
  return { files: { ...environment.files, pathExists }, leftInCopy };
}

/** The handoff tool of one agent of a workflow, from the agent's compiled
 *  output. A refused submission carries its deliverable payload, so its
 *  owner delivers the repaired work when correction runs out. */
export function handoffToolSchemaFromOutput(output: CompiledOutput): HandoffToolSchema {
  return {
    input: output.toolInput,
    async accept(submission, context) {
      const { executionCwd, scratchDir, readCommandEvidence, readToolResults } = context;
      const { files, leftInCopy } = artifactPaths(context);
      const accepted = await acceptAgentOutput(output, submission, { ...files, executionCwd, scratchDir, readCommandEvidence, readToolResults });
      if (accepted.ok) return accepted;
      const recovery = leftInCopy.length === 0 ? accepted.recovery : `These files exist, but they did not land in the project: ${leftInCopy.join(", ")}. A file that the project ignores never lands. Write them to a path that is not ignored, and name that path. ${accepted.recovery}`;
      return { ...accepted, recovery, ...(accepted.payload === undefined ? {} : { payload: await deliverablePayload(output, accepted.payload, readToolResults) }) };
    },
  };
}
