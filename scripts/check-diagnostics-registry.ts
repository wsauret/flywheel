import * as fs from "node:fs";
import * as path from "node:path";
import type { Node } from "web-tree-sitter";
import { registeredDiagnosticTypes } from "../src/infra/diagnostics/diagnostics-registry.js";
import { loadTreeSitterParser } from "../src/infra/parsing/tree-sitter-parser.js";
import { DEBUG_RUNTIME_EVENT_TYPES } from "../src/infra/substrate/runtime-facts/runtime-event-types.js";
import { PROVIDER_REQUEST_DIAGNOSTIC_TYPES } from "../src/orchestration/session/runtime-facts/provider-request-audit-facts.js";

// Every record family that reaches the JSONL diagnostics sink must declare its
// tier in src/infra/diagnostics/diagnostics-registry.ts. Without this gate a new family is
// simply absent from the table, which the sink treats as DEBUG: correct, and
// silent. The author never learns their records are not being written, and the
// reverse mistake - a per-event family declared INFO - is only ever caught by
// a disk filling up. This check makes the omission a build failure and points
// at the one file that decides.
//
// A `DebugLog.record` call that spells its type is found by the scan. A call
// that computes its type cannot be read from the syntax, so its file states the
// types below.
//
// Call rate is not statically knowable, so this gate enforces the declaration,
// not the choice. The sink reports an INFO family that turns out high volume at
// runtime (HIGH_VOLUME_TYPE_RECORDS in debug-log.ts).

/** The types a file writes through a computed `type`: the list itself, or a
 *  pattern whose first group captures each type in that file's own source. */
type ComputedTypes = readonly string[] | RegExp;

const COMPUTED_PRODUCERS: ReadonlyMap<string, ComputedTypes> = new Map<string, ComputedTypes>([
  ["src/infra/diagnostics/log.ts", ["log.debug", "log.info", "log.warn", "log.error"]],
  ["src/infra/diagnostics/startup-timeline.ts", /emit\(\{\s*type:\s*"([^"]+)"/g],
  ["src/orchestration/session/diagnostics/provider-request-audit-recorder.ts", PROVIDER_REQUEST_DIAGNOSTIC_TYPES],
  ["src/orchestration/session/persistence/create-session-infra.ts", DEBUG_RUNTIME_EVENT_TYPES],
  ["src/orchestration/app-service/executor/processor-governor.ts", /"(runtime\.processor_admission\.[a-z_]+)"/g],
  ["src/tui/transcript/output-window/output-window-scroll-anomalies.ts", /"(tui\.(?:scroll\.fight|row\.mount_churn)\.[a-z_]+)"/g],
  // These three pass on records that a Worker already wrote through the sink, so
  // they add no type of their own.
  ["src/orchestration/app-service/background/runtime-maintenance-owner.ts", []],
  ["src/orchestration/update/update-worker-installer.ts", []],
  ["src/infra/process/locks/publication-host.ts", []],
]);

interface RecordCall {
  readonly line: number;
  /** Undefined when the call does not spell its type as a string literal. */
  readonly type: string | undefined;
}

function listSourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(full);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function literalType(recordReference: Node): string | undefined {
  const call = recordReference.parent;
  const input = call?.type === "call_expression" ? call.childForFieldName("arguments")?.firstNamedChild : undefined;
  if (input?.type !== "object") return undefined;
  const type = input.namedChildren.find((property) => property?.type === "pair" && property.childForFieldName("key")?.text === "type");
  const value = type?.childForFieldName("value");
  return value?.type === "string" ? value.text.slice(1, -1) : undefined;
}

async function recordCalls(file: string, source: string): Promise<RecordCall[]> {
  const parser = await loadTreeSitterParser(file.endsWith(".tsx") ? "tsx" : "typescript");
  const tree = parser.parse(source);
  if (!tree) throw new Error(`${file}: cannot parse`);
  try {
    if (tree.rootNode.hasError) throw new Error(`${file}: cannot parse source`);
    return tree.rootNode.descendantsOfType("member_expression")
      .filter((node): node is Node => node?.text === "DebugLog.record")
      .map((node) => ({ line: node.startPosition.row + 1, type: literalType(node) }));
  } finally {
    tree.delete();
  }
}

export interface DiagnosticsRegistryReport {
  readonly problems: readonly string[];
  /** Record types that a producer writes. */
  readonly produced: ReadonlySet<string>;
}

/** Compares the record types that `src` writes with the registered ones, in
 *  both directions, and reports each producer whose type nothing states. */
export async function findDiagnosticsRegistryProblems(
  repoRoot: string,
  registered: readonly string[],
  computedProducers: ReadonlyMap<string, ComputedTypes>,
): Promise<DiagnosticsRegistryReport> {
  const origins = new Map<string, string>();
  const problems: string[] = [];
  const unusedDeclarations = new Set(computedProducers.keys());

  for (const full of listSourceFiles(path.join(repoRoot, "src")).sort()) {
    const source = fs.readFileSync(full, "utf8");
    if (!source.includes("DebugLog.record")) continue;
    const file = path.relative(repoRoot, full).split(path.sep).join("/");
    const calls = await recordCalls(file, source);
    for (const { type, line } of calls) if (type !== undefined) origins.set(type, `${file}:${line}`);

    const computed = calls.filter((call) => call.type === undefined);
    if (computed.length === 0) continue;
    const types = computedProducers.get(file);
    if (types === undefined) {
      for (const { line } of computed) {
        problems.push(`  ${file}:${line}\n    computes the type of its record. Pass a string literal, or state the types that the file\n    writes in COMPUTED_PRODUCERS in scripts/check-diagnostics-registry.ts.`);
      }
      continue;
    }
    unusedDeclarations.delete(file);
    const stated = types instanceof RegExp ? [...source.matchAll(types)].flatMap((match) => match[1] ?? []) : types;
    for (const type of stated) origins.set(type, file);
  }

  for (const file of unusedDeclarations) {
    problems.push(`  ${file}\n    is declared in COMPUTED_PRODUCERS in scripts/check-diagnostics-registry.ts\n    but computes no record type. Remove the entry.`);
  }

  const declared = new Set(registered);
  for (const [type, origin] of origins) {
    if (!declared.has(type)) {
      problems.push(`  ${type}\n    written by ${origin}\n    but absent from src/infra/diagnostics/diagnostics-registry.ts, so the sink keeps it at DEBUG.`);
    }
  }
  for (const type of registered) {
    if (!origins.has(type)) {
      problems.push(`  ${type}\n    declared in src/infra/diagnostics/diagnostics-registry.ts\n    but no producer writes it. Remove the entry so the table stays an account of the real stream.`);
    }
  }
  return { problems, produced: new Set(origins.keys()) };
}

if (import.meta.main) {
  const { problems, produced } = await findDiagnosticsRegistryProblems(path.resolve(import.meta.dir, ".."), registeredDiagnosticTypes(), COMPUTED_PRODUCERS);
  if (problems.length > 0) {
    console.error("diagnostics registry is out of date:\n");
    console.error(problems.join("\n\n"));
    console.error("\nDeclare each record type with the tier it deserves (ARCH-RUNTIME-076). INFO is for one record per");
    console.error("decision, state change, or finished unit of work. A family that records per call, per request, per");
    console.error("stream event, per read, or per store change is DEBUG. A family that matters only when the work failed");
    console.error("or ran slow is notable.");
    process.exit(1);
  }
  console.log(`diagnostics: ${produced.size} record type(s) declared`);
}
