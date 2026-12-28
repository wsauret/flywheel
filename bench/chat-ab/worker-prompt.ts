import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { resolveEventStoreDbFile } from "../../src/infra/platform/files/paths.js";
import { canonicalModelId } from "../../src/infra/providers/model-id.js";
import { NO_CONTENT, type ContentResolver } from "../../src/infra/substrate/runtime-facts/tool-content.js";
import { matchesEventType } from "../../src/infra/substrate/store/search/event-store-search.js";
import { openReadonlyEventReader } from "../../src/infra/substrate/store/sqlite-event-store.js";
import { bytesIdentity, structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import type { HeadlessBenchmarkExecution } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";
import { createJsonFile } from "../../src/orchestration/modules/development/benchmark/campaign/json-lines.js";
import { renderSystemPrompt, SYSTEM_PROMPT_SEPARATOR } from "../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { joinSystemPromptParts } from "../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { CampaignHash } from "./campaign-store.js";
import type { captureCampaignEventSearch } from "./campaign-subject.js";
import { collectPromptSkillEvidence, occurrences } from "./prompt-skill-evidence.js";
import { projectStateDir } from "../../src/infra/platform/files/project-state-directory.js";
import { listedProviders } from "./worker-providers.js";

const Target = Schema.Literals(["chat-body", "core-system", "engineering-doctrine", "project-instructions"]);
const Pin = Schema.Struct({
  version: Schema.Literal(1), sha256: CampaignHash, target: Target,
  direction: Schema.Literals(["add", "edit", "remove"]),
  allowedLoss: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  beforeSha256: CampaignHash, afterSha256: CampaignHash,
});
export const WorkerPrompt = Schema.Struct({ ...Pin.fields, mode: Schema.Literals(["paired", "unchanged"]) });
const Manifest = Schema.Struct({
  pin: Pin, revision: Schema.String, path: Schema.String, before: Schema.String, after: Schema.String,
  files: Schema.Struct({ baseline: Schema.optionalKey(CampaignHash), candidate: CampaignHash }),
  nativeProject: Schema.optionalKey(Schema.Literal(true)),
});

interface PromptRequest {
  readonly revision: string;
  readonly arm: "baseline" | "candidate";
  readonly model: string;
  readonly provider: string;
  readonly effort: string;
  readonly controller?: string;
  readonly prompt?: typeof WorkerPrompt.Type;
}

/** The root controller changes only the selected source. Other arm bytes remain under the inaccessible controller. */
export async function openWorkerPromptSource(controller: string, source: string, request: PromptRequest) {
  const directory = join(controller, "prompt-treatment");
  const text = await Bun.file(join(directory, "manifest.json")).exists()
    ? await readFile(join(directory, "manifest.json"), "utf8") : undefined;
  const prompt = request.prompt;
  if (Boolean(text) !== Boolean(prompt)) throw new Error("Prompt plan and worker image do not match");
  if (!prompt || !text) {
    await chmod(source, 0o755);
    return undefined;
  }
  if (prompt.target === "core-system") throw new Error("Core system is inactive in root Chat");
  const manifest = Schema.decodeUnknownSync(Manifest, { onExcessProperty: "error" })(JSON.parse(text));
  const { mode, ...pin } = prompt;
  const { before, after } = manifest;
  if (structuredIdentity(pin) !== structuredIdentity(manifest.pin) || request.revision !== manifest.revision
    || (await readFile(join(controller, "controller.sha256"), "utf8")).trim() !== request.controller
    || bytesIdentity(before) !== pin.beforeSha256 || bytesIdentity(after) !== pin.afterSha256) {
    throw new Error("Prompt source pin changed");
  }
  const selected = mode === "paired" ? request.arm : "baseline";
  // Isolate repeat/session history and runtime caches by requiring a fresh container for every slot.
  await writeFile(join(directory, "selected"), selected, { flag: "wx", mode: 0o600 });
  const expected = manifest.files[selected];
  if (expected) {
    const bytes = await readFile(join(directory, selected));
    if (bytesIdentity(bytes) !== expected) throw new Error("Staged prompt source changed");
    await writeFile(join(source, manifest.path), bytes);
  }
  await chmod(source, 0o755);
  return { before, after, selected, nativeProject: manifest.nativeProject };
}

const PromptPart = Schema.Struct({
  label: Schema.String, tier: Schema.Literals(["stable", "session", "conversation"]), text: Schema.String,
});
const Fact = Schema.Struct({
  source: Schema.String, type: Schema.String,
  sessionId: Schema.optionalKey(Schema.String), payload: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  position: Schema.optionalKey(Schema.Number), aggregateId: Schema.optionalKey(Schema.String),
});
const Fixed = Schema.Struct({ conversationId: Schema.String, parts: Schema.Array(PromptPart) });
const Assembled = Schema.Struct({
  requestId: Schema.String, systemPromptHash: CampaignHash, toolSurfaceHash: CampaignHash,
});
const labels = {
  "chat-body": "chat body", "core-system": "core system prompt",
  "engineering-doctrine": "engineering doctrine", "project-instructions": "AGENTS.md instructions",
} as const;

type PinnedRequest = PromptRequest & { readonly prompt: typeof WorkerPrompt.Type };
type Selection = NonNullable<Awaited<ReturnType<typeof openWorkerPromptSource>>>;
type Executions = readonly Pick<HeadlessBenchmarkExecution, "evidence">[];
const PROMPT_EVENTS = [
  "conversation.prompt.fixed", "prompt.assembled", "skill.loaded", "log.warn",
  "tool.input.completed", "chat.entries.appended", "chat.entries.corrected",
] as const;
const decodeFact = Schema.decodeUnknownSync(Fact);
const decodeFixed = Schema.decodeUnknownSync(Fixed);
const decodeAssembled = Schema.decodeUnknownSync(Assembled);

function collectWorkerPrompt(request: PinnedRequest, selection: Selection) {
  const gaps = new Set<string>();
  const assembled = new Map<string, typeof Assembled.Type>();
  const fixed = new Map<string, typeof Fixed.Type>();
  const before = selection.before.trim();
  const after = selection.after.trim();
  const skills = collectPromptSkillEvidence(before, after, gaps);
  const imports = new Map<string, { labelSha256: string; sha256: string; count: number }>();
  function observe({ sessionId, source, type, payload, position, aggregateId }: typeof Fact.Type) {
    if (source === "log" && type === "log.warn" && payload?.service === "project-instructions"
      && payload.message === "AGENTS.md inputs omitted") gaps.add("instruction-imports-omitted");
    if (source !== "store" || !sessionId || !payload) return;
    if (type === "conversation.prompt.fixed") {
      const baseline = decodeFixed(payload);
      const hash = bytesIdentity(renderSystemPrompt(joinSystemPromptParts(baseline.parts)));
      fixed.set(`${sessionId}:${baseline.conversationId}:${hash}`, baseline);
    } else if (type === "prompt.assembled") {
      const row = decodeAssembled(payload);
      assembled.set(`${sessionId}:${row.requestId}`, row);
    } else {
      skills.record(sessionId, type, payload, position, aggregateId);
    }
  }
  function finish(executions: Executions, content?: ContentResolver) {
    const seen = new Set<string>();
    const counted = new Set<string>();
    const requests = executions.flatMap(execution => {
      if (execution.evidence.kind !== "observed") {
        gaps.add("execution-evidence-unavailable");
        return [];
      }
      const evidence = execution.evidence.value;
      if (evidence.descendantDiscovery !== "current-metadata") gaps.add("descendants-unavailable");
      return evidence.sessions.flatMap(session => session.requests.flatMap(row => {
        const key = `${session.sessionId}:${row.requestId}`;
        if (seen.has(key) || row.purpose !== "normal" || row.dispatchState !== "dispatched") return [];
        seen.add(key);
        const root = session.sessionId === evidence.rootSessionId;
        if (root) {
          if ((row.model !== undefined && canonicalModelId(row.model) !== canonicalModelId(request.model))
            || (row.accessProvider !== undefined && !listedProviders(request.provider).includes(row.accessProvider))
            || (row.reasoningEffort !== undefined && row.reasoningEffort !== request.effort)) {
            throw new Error("Serving identity changed during prompt trial");
          }
          if (!row.model || !row.accessProvider || !row.reasoningEffort) gaps.add("root-serving-identity-unavailable");
        }
        const audit = assembled.get(key);
        const fixedKey = `${session.sessionId}:${row.identity.conversationId}:${audit?.systemPromptHash}`;
        const baseline = fixed.get(fixedKey);
        if (!audit || !baseline) gaps.add("rendered-components-unavailable");
        const parts = baseline?.parts ?? [];
        const component = parts.find(part => part.label === labels[request.prompt.target]);
        const selected = selection.selected === "candidate" ? selection.after : selection.before;
        const rendered = component === undefined && !root ? "" : selected.trim();
        const whole = parts.map(part => part.text).join(SYSTEM_PROMPT_SEPARATOR);
        const beforeOccurrences = occurrences(whole, before);
        const afterOccurrences = occurrences(whole, after);
        if (baseline) {
          if (root && !component && (request.prompt.target !== "project-instructions" || rendered)) gaps.add("target-component-not-present");
          if (rendered && occurrences(component?.text ?? "", rendered) !== 1) gaps.add("selected-rule-not-rendered-once");
          if (beforeOccurrences !== occurrences(rendered, before) || afterOccurrences !== occurrences(rendered, after)) {
            gaps.add("rule-also-present-outside-selected-group");
          }
          if (component && /\{\{(?:if:|else\}\}|end\}\})/.test(component.text)) gaps.add("unrendered-capability-markers");
          if (!counted.has(fixedKey)) {
            counted.add(fixedKey);
            const instructions = parts.find(part => part.label === labels["project-instructions"])?.text ?? "";
            for (const section of instructions.split(SYSTEM_PROMPT_SEPARATOR)) {
              if (section.includes("[UNREADABLE:")) gaps.add("instruction-input-unreadable");
              const imported = /^(## Imported instructions \([^\n]*\))\n\n([\s\S]*)$/.exec(section);
              if (!imported?.[1] || imported[2] === undefined) continue;
              const labelSha256 = bytesIdentity(imported[1]);
              const sha256 = bytesIdentity(imported[2].trim());
              const id = `${labelSha256}:${sha256}`;
              const occurrence = imports.get(id);
              if (occurrence) occurrence.count++;
              else imports.set(id, { labelSha256, sha256, count: 1 });
            }
          }
        }
        return [{
          sessionId: session.sessionId, requestId: row.requestId, root,
          model: row.model === undefined ? null : root ? request.model : row.model,
          servedModel: row.model ?? null, provider: row.accessProvider ?? null, effort: row.reasoningEffort ?? null,
          toolSurfaceSha256: audit?.toolSurfaceHash ?? null, systemPromptSha256: audit?.systemPromptHash ?? null,
          components: parts.map(part => ({ label: part.label, sha256: bytesIdentity(part.text) })),
          beforeOccurrences: baseline ? beforeOccurrences : null, afterOccurrences: baseline ? afterOccurrences : null,
        }];
      }));
    });
    if (!requests.some(row => row.root)) gaps.add("root-request-unavailable");
    const renderedSkills = skills.finish(content);
    return {
      version: 2, prompt: request.prompt, arm: request.arm, verified: gaps.size === 0, gaps: [...gaps].sort(), requests,
      // The loader substitutes the rendered section, not the file the agent can read in its checkout.
      originalProjectRuleAvailable: Boolean(selection.nativeProject && before && selection.selected === "candidate"),
      imports: [...imports.values()], skills: renderedSkills,
    };
  }
  return { observe, finish, incomplete: () => gaps.add("prompt-event-search-unavailable") };
}

/** Correlate rendered prompt and skill evidence with native execution receipts. */
export function summarizeWorkerPrompt(request: PinnedRequest, selection: Selection, executions: Executions, jsonl: string, content?: ContentResolver) {
  const prompt = collectWorkerPrompt(request, selection);
  for (const line of jsonl.split("\n")) {
    if (line.trim()) prompt.observe(decodeFact(JSON.parse(line)));
  }
  return prompt.finish(executions, content);
}

/** Reduce the audit during the existing artifact export. Keep only the original artifact selection. */
export function workerPromptCapture(
  request: PromptRequest, selection: Selection | undefined, executions: Executions,
  directory: string, projectRoot: string,
  search: (id: string | undefined, types: string | readonly string[], path: string, keepLine?: (line: string) => boolean)
    => ReturnType<typeof captureCampaignEventSearch>,
) {
  if (!request.prompt || !selection) return { search, write: async () => undefined };
  const prompt = collectWorkerPrompt({ ...request, prompt: request.prompt }, selection);
  return {
    async search(id: string | undefined, types: string | readonly string[], path: string) {
      const retained = typeof types === "string" ? [types] : types;
      try {
        return await search(id, [...new Set([...retained, ...PROMPT_EVENTS])], path, line => {
          const fact = decodeFact(JSON.parse(line));
          prompt.observe(fact);
          return matchesEventType(fact.type, retained);
        });
      } catch (error) {
        prompt.incomplete();
        throw error;
      }
    },
    async write() {
      const path = "prompt-evidence.json";
      let reader: ReturnType<typeof openReadonlyEventReader> | undefined;
      try {
        const proof = prompt.finish(executions, {
          ...NO_CONTENT,
          resolve: (sessionId, digest) =>
            (reader ??= openReadonlyEventReader(resolveEventStoreDbFile(projectStateDir(projectRoot)))).toolContent.resolve(sessionId, digest),
        });
        const bytes = JSON.stringify(proof);
        await createJsonFile(join(directory, path), bytes);
        return { path, sha256: bytesIdentity(bytes) };
      } finally {
        reader?.close();
      }
    },
  };
}
