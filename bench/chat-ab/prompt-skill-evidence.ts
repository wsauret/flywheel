import { Schema } from "effect";
import { referencePartReference, resolveToolContentReference, type ContentResolver } from "../../src/infra/substrate/runtime-facts/tool-content.js";
import { bytesIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";

const ToolInput = Schema.Struct({
  toolUseId: Schema.String, toolName: Schema.String, input: Schema.Unknown,
});
const SkillInput = Schema.Struct({ action: Schema.Literals(["load", "resource"]), skill_id: Schema.String });
const ToolResult = Schema.Struct({
  kind: Schema.Literal("toolResult"), toolUseId: Schema.String, content: Schema.Array(Schema.Unknown),
  isError: Schema.optionalKey(Schema.Boolean), blocked: Schema.optionalKey(Schema.Boolean), interrupted: Schema.optionalKey(Schema.Boolean),
});
const Entry = Schema.Struct({
  id: Schema.String, kind: Schema.String, message: Schema.optionalKey(Schema.Unknown), displayOnly: Schema.optionalKey(Schema.Boolean),
});
const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const decodeInput = Schema.decodeUnknownOption(ToolInput);
const decodeSkill = Schema.decodeUnknownOption(SkillInput);
const decodeEntry = Schema.decodeUnknownOption(Entry);
const decodeResult = Schema.decodeUnknownOption(ToolResult);
const decodeText = Schema.decodeUnknownOption(Text);

type SkillAction = typeof SkillInput.Type.action;
interface Receipt {
  sha256: string | null;
  beforeOccurrences: number | null;
  afterOccurrences: number | null;
}
type Evidence = Receipt | { sha256: string; bytes: number } | "unsuccessful";
interface StoredResult {
  sessionId: string;
  position: number;
  type: string;
  aggregateId: string;
  toolUseId: string;
  evidence: Evidence;
}
type Rendered = Receipt & { action: SkillAction };
const unavailable = { sha256: null, beforeOccurrences: null, afterOccurrences: null } as const;

export function occurrences(text: string, rule: string): number | null {
  return rule ? text.split(rule).length - 1 : null;
}

/** Reduce native skill calls and their conversation results without retaining prompt body text. */
export function collectPromptSkillEvidence(before: string, after: string, gaps: Set<string>) {
  const toolCalls = new Map<string, { sessionId: string; toolUseId: string; skill: typeof SkillInput.Type } | null>();
  const loadFacts = new Map<string, { name: string; count: number }>();
  const entries = new Map<string, { position: number; result?: StoredResult }>();
  const receipt = (body: string): Receipt => ({
    sha256: bytesIdentity(body), beforeOccurrences: occurrences(body, before), afterOccurrences: occurrences(body, after),
  });
  const key = (sessionId: string, id: string) => `${sessionId}:${id}`;

  return {
    record(sessionId: string, type: string, payload: { readonly [key: string]: unknown }, position?: number, aggregateId?: string) {
      if (type === "skill.loaded" && typeof payload.name === "string") {
        const id = key(sessionId, payload.name);
        loadFacts.set(id, { name: payload.name, count: (loadFacts.get(id)?.count ?? 0) + 1 });
      } else if (type === "tool.input.completed") {
        const input = decodeInput(payload);
        if (input._tag === "None") return;
        const { toolUseId, toolName, input: args } = input.value;
        const skill = toolName === "skill" ? decodeSkill(args) : undefined;
        toolCalls.set(key(sessionId, toolUseId), skill?._tag === "Some" ? { sessionId, toolUseId, skill: skill.value } : null);
      } else if (type === "chat.entries.appended" || type === "chat.entries.corrected") {
        if (position === undefined || aggregateId === undefined || !Array.isArray(payload.entries)) return;
        for (const raw of payload.entries) {
          const entry = decodeEntry(raw);
          if (entry._tag === "None") continue;
          const { id, kind, message, displayOnly } = entry.value;
          const entryKey = JSON.stringify([sessionId, payload.conversationId, id]);
          if ((entries.get(entryKey)?.position ?? -1) > position) continue;
          const result = kind === "message" && !displayOnly ? decodeResult(message) : undefined;
          if (result?._tag !== "Some") {
            if (type === "chat.entries.corrected") entries.set(entryKey, { position });
            continue;
          }
          const { toolUseId, content, isError, blocked, interrupted } = result.value;
          if (toolCalls.get(key(sessionId, toolUseId)) === null) {
            if (type === "chat.entries.corrected") entries.set(entryKey, { position });
            continue;
          }
          // The native load and resource branches return one text part. An unknown
          // shape supplies no proof. The preview is not evidence of the full text.
          const part = content.length === 1 ? content[0] : undefined;
          const text = decodeText(part);
          const ref = referencePartReference(part);
          const evidence = isError || blocked || interrupted ? "unsuccessful"
            : text._tag === "Some" ? receipt(text.value.text)
              : ref ? { sha256: ref.sha256, bytes: ref.bytes } : unavailable;
          entries.set(entryKey, { position, result: { sessionId, position, type, aggregateId, toolUseId, evidence } });
        }
      }
    },
    finish(content?: ContentResolver) {
      const byCall = new Map<string, StoredResult[]>();
      for (const { result } of entries.values()) {
        if (!result) continue;
        const id = key(result.sessionId, result.toolUseId);
        if (!toolCalls.get(id)) continue;
        const existing = byCall.get(id);
        if (existing) existing.push(result);
        else byCall.set(id, [result]);
      }
      const skills = new Map<string, Rendered[]>();
      const push = (name: string, value: Rendered) => {
        const group = skills.get(name);
        if (group) group.push(value);
        else skills.set(name, [value]);
      };
      const observedLoads = new Map<string, number>();
      for (const call of toolCalls.values()) {
        if (!call) continue;
        const { sessionId, toolUseId, skill: { action, skill_id: name } } = call;
        const records = byCall.get(key(sessionId, toolUseId)) ?? [];
        const [row] = records;
        if (records.length === 1 && row?.evidence === "unsuccessful") continue;
        if (action === "load") {
          const loadKey = key(sessionId, name);
          observedLoads.set(loadKey, (observedLoads.get(loadKey) ?? 0) + 1);
        }
        let reduced: Receipt = unavailable;
        if (row && records.length === 1 && row.evidence !== "unsuccessful") {
          const { evidence } = row;
          if (!("bytes" in evidence)) reduced = evidence;
          else if (content) {
            try {
              reduced = receipt(resolveToolContentReference(content, sessionId, { ...evidence, preview: "" }, {
                eventPosition: row.position, eventType: row.type, aggregateId: row.aggregateId,
              }));
            } catch {
              // A missing or mismatched session blob is not evidence of absence.
            }
          }
        }
        if (reduced.sha256 === null) gaps.add("skill-content-unavailable");
        if ((reduced.beforeOccurrences ?? 0) > 0 || (reduced.afterOccurrences ?? 0) > 0) gaps.add("rule-present-in-loaded-skill");
        push(name, { action, ...reduced });
      }
      for (const [id, { name, count }] of loadFacts) {
        for (let missing = count - (observedLoads.get(id) ?? 0); missing > 0; missing--) {
          gaps.add("skill-content-unavailable");
          push(name, { action: "load", ...unavailable });
        }
      }
      return [...skills].map(([name, rendered]) => ({ name, count: rendered.length, rendered }));
    },
  };
}
