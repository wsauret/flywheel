import { Schema } from "effect";
import type { DefinitionProvenance } from "../provenance/definition-provenance.js";
import { WorkflowDefinitionSchema, type AuthoredWorkflow, type WorkflowDefinition } from "../schema/workflow-schema.js";
import type { AssetLocation } from "./definition-assets.js";
import { loadBriefs, loadWorkflowInputContract } from "./brief.js";
import { errorMessage } from "../../infra/diagnostics/error-message.js";

/** Attach to one decoded definition what its files hold: the briefs, their
 *  output contracts, and the input contract, read once from `location`.
 *  A published revision never reads them again, so an edit lands only
 *  through a reload. Throws an AggregateError with one error for each agent
 *  and for the input that failed to load, each naming the file or agent at
 *  fault. */
export function withLoadedContent(definition: AuthoredWorkflow, input: {
  readonly location: AssetLocation | undefined;
  readonly provenance: DefinitionProvenance;
}): WorkflowDefinition {
  // Brief loading reads the provenance: a workflow file's counted lists
  // take a default `max` (refer to `loadBriefs`).
  const workflow = { ...definition, provenance: input.provenance };
  const errors: unknown[] = [];
  const attempt = <T>(load: () => T): T | undefined => {
    try {
      return load();
    } catch (error) {
      errors.push(...(error instanceof AggregateError ? error.errors : [error]));
      return undefined;
    }
  };
  const inputContract = attempt(() => loadWorkflowInputContract(workflow, input.location));
  const loaded = attempt(() => loadBriefs(workflow, input.location, inputContract ?? null));
  // Every agent and the input load, so one refusal names each of them.
  if (loaded === undefined || inputContract === undefined) throw new AggregateError(errors, errors.map(errorMessage).join("\n"));
  return { ...workflow, briefs: loaded.briefs, inputContract };
}

/** Rebuild the definition that a run recorded at launch, so the run reads the
 *  same inline briefs. Throws when the record does not decode in the current
 *  grammar or an agent cannot load its brief. */
export function recordedWorkflow(record: unknown, provenance: DefinitionProvenance): WorkflowDefinition {
  const definition = Schema.decodeUnknownSync(WorkflowDefinitionSchema, { onExcessProperty: "error", errors: "all" })(record);
  return withLoadedContent(definition, { location: undefined, provenance });
}

/** One module's definition bundle: a directory holding `workflows/` and
 *  `skills/`, loaded as bundled definitions that carry the bundle id so
 *  availability can require the owning module (ARCH-STRUCTURE-031). */
export interface DefinitionBundle {
  readonly id: string;
  readonly root: string;
}
