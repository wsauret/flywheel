import { Schema } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DefinitionLayer } from "../../src/infra/definitions/definition-resolution.js";
import { DefinitionProvenanceSchema, type DefinitionError, type DefinitionProvenance } from "../../src/workflows/provenance/definition-provenance.js";
import type { AssetLocation } from "../../src/workflows/definitions/definition-assets.js";
import { decodeWorkflowFile, type DecodedWorkflowFile } from "../../src/workflows/vm/admission/workflow-file.js";
import { withLoadedContent } from "../../src/workflows/definitions/loader.js";
import { WorkflowDefinitionSchema, type WorkflowDefinition } from "../../src/workflows/schema/workflow-schema.js";
import { type StagedWorkflowFile, stageWorkflowSource } from "../../src/orchestration/agent-runtime/tools/definitions/workflow-staging.js";

/** Loads explicit fixture files without a production definition catalog or layer merge. */
export function loadWorkflowFiles(entries: Iterable<{ file: string; location: AssetLocation; content: string }>, layer: DefinitionLayer = "project", bundle?: string) {
  const results = new Map<string, WorkflowDefinition>();
  const decoded = new Map<string, DecodedWorkflowFile>();
  const errors: DefinitionError[] = [];
  for (const { file, location, content } of entries) {
    const result = decodeWorkflowFile({ file, content });
    if (!result.ok) {
      errors.push(...result.diagnostics.map(({ keyPath, message }) => ({ file, layer, message: keyPath === "(root)" ? message : `${keyPath}: ${message}` })));
      continue;
    }
    decoded.set(result.definition.id, result);
    try {
      results.set(result.definition.id, withLoadedContent(result.definition, {
        location,
        provenance: { filePath: file, layer, id: result.definition.id, ...(bundle ? { bundle } : {}) },
      }));
    } catch (error) {
      errors.push({ file, layer, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, decoded, errors };
}

/** Reads the YAML fixture files of one test-owned folder. No precedence or registration applies. */
export function loadWorkflowDefinitions(dir: string, layer: DefinitionLayer = "project", bundle?: string) {
  return loadWorkflowFiles(readdirSync(dir).filter((name) => /\.ya?ml$/u.test(name)).sort().map((path) => ({
    file: join(dir, path), location: { dir, path }, content: readFileSync(join(dir, path), "utf8"),
  })), layer, bundle);
}

/** Decodes one authored workflow document and loads its inline briefs and
 *  input contract as the loader does for a file with no location. A
 *  `provenance` on the document or in the argument names the file;
 *  otherwise it is a project file named after the workflow. */
export function loadedWorkflow(document: unknown, provenance?: Partial<DefinitionProvenance>): WorkflowDefinition {
  const definition = Schema.decodeUnknownSync(WorkflowDefinitionSchema)(document);
  const { provenance: stated } = Schema.decodeUnknownSync(StatedProvenanceSchema)(document);
  return withLoadedContent(definition, {
    location: undefined,
    provenance: { layer: "project", filePath: `${definition.id}.workflow.yaml`, id: definition.id, ...stated, ...provenance },
  });
}

/** Saves `content` in the session's workflow directory as a `workflow` call
 *  with content does, and answers the staged file: its path and the saved
 *  bytes, which a path launch takes as they are. */
export function stagedWorkflowContent(sessionDir: string, content: string): StagedWorkflowFile {
  const staged = stageWorkflowSource({ kind: "content", content }, sessionDir, sessionDir);
  if ("error" in staged) throw new Error(staged.error);
  return staged;
}

const StatedProvenanceSchema = Schema.Struct({ provenance: Schema.optionalKey(DefinitionProvenanceSchema) });
