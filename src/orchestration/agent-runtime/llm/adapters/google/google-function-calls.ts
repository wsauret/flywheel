import type { FunctionCall, PartialArg } from "@google/genai";
import { isRecord } from "../../../../../infra/guards/record.js";
import { LlmStreamError } from "../../errors.js";
import { canonicalToolCallId } from "../../conversions/provider-id.js";
import type { ProviderStreamEvent, ToolDef } from "../../types.js";

function malformed(): never {
  throw new LlmStreamError("Google returned incomplete or malformed function arguments", "transient");
}

/** One Google stream attempt. Calls arrive in order, even when the model requests parallel execution. */
export class GoogleFunctionCalls {
  private readonly ids = new Set<string>();
  private current?: { name: string; id: string; signature?: string; args: PartialArguments };
  private failure?: LlmStreamError;

  constructor(private readonly tools: readonly ToolDef[], private readonly nextId: (name: string) => string) {}

  get hasCalls(): boolean { return this.ids.size > 0; }

  /** @yields {ProviderStreamEvent} One start and the preview deltas. Only a closed call yields a dispatchable tool use. */
  *accept(call: FunctionCall, signature?: string): Generator<ProviderStreamEvent> {
    if (this.failure) return;
    try {
      if (call.willContinue !== undefined && typeof call.willContinue !== "boolean") malformed();
      if (!this.current) {
        const { name } = call;
        if (!name || typeof name !== "string" || (call.id !== undefined && typeof call.id !== "string")) malformed();
        // Gemini sometimes reuses an id for parallel calls. The dispatcher would drop the second one. A call without an
        // id is named after its function, which the model chooses, so both kinds of id are canonicalized.
        const provided = call.id && canonicalToolCallId(call.id);
        const id = provided && !this.ids.has(provided) ? provided : canonicalToolCallId(this.nextId(name));
        this.ids.add(id);
        yield { kind: "tool_input_start", toolUseId: id, name };
        if (!call.willContinue && call.partialArgs === undefined) {
          const input = call.args === undefined ? {} : call.args;
          if (!isRecord(input)) malformed();
          yield { kind: "tool_input_delta", toolUseId: id, partialJson: JSON.stringify(input) };
          yield { kind: "tool_use", toolCall: { id, name, input, ...(signature ? { thoughtSignature: signature } : {}) } };
          return;
        }
        const schema = this.tools.find((tool) => tool.name === name)?.input_schema;
        this.current = { name, id, args: new PartialArguments(schema) };
      } else if (call.name !== undefined || call.id !== undefined) {
        malformed();
      }
      if (call.args !== undefined || (call.partialArgs !== undefined && !Array.isArray(call.partialArgs))) malformed();
      if (signature) this.current.signature = signature;
      const { name, id, args } = this.current;
      const parts = call.partialArgs ?? [];
      const partialJson = args.append(parts, !call.willContinue);
      if (partialJson) {
        // Only the values are streamed model text. Adapter framing must not start or extend generation timing.
        const generationText = parts.map((part) => part.stringValue ?? part.numberValue ?? part.boolValue
          ?? (part.nullValue === undefined ? "" : "null")).join("");
        yield { kind: "tool_input_delta", toolUseId: id, partialJson, generationText };
      }
      if (call.willContinue) return;
      const input = args.input();
      const thoughtSignature = this.current.signature;
      this.current = undefined;
      yield { kind: "tool_use", toolCall: { id, name, input, ...(thoughtSignature ? { thoughtSignature } : {}) } };
    } catch (error) {
      // Drain for usage and the provider's terminal reason (notably MAX_TOKENS), never for another call.
      if (!(error instanceof LlmStreamError)) throw error;
      this.failure = error;
    }
  }

  /** Check after resolving the provider's finish reason, so truncation retains its own recovery path. */
  checkComplete(): void {
    if (this.failure) throw this.failure;
    if (this.current) malformed();
  }
}

type Key = string | number;
type Container = { key: Key; keys: Set<string> } | { key: Key; length: number };

// Vertex sends leaves in document order. The preview is the only argument buffer. No property assignment
// through a provider-supplied key, and no parsing or serializing the growing prefix for each fragment.
class PartialArguments {
  private readonly json: string[] = [];
  private readonly stack: Container[] = [{ key: "$", keys: new Set() }];
  private stringPath?: string;

  constructor(private readonly schema: ToolDef["input_schema"] | undefined) {}

  input() {
    const input: unknown = JSON.parse(this.json.join(""));
    if (!isRecord(input)) malformed();
    return input;
  }

  append(parts: PartialArg[], final: boolean): string {
    let delta = this.json.length === 0 ? "{" : "";
    for (const part of parts) delta += this.fragment(part);
    if (final) {
      if (this.stringPath) malformed();
      delta += this.closeTo(0);
    }
    if (delta) this.json.push(delta);
    return delta;
  }

  private fragment(part: PartialArg): string {
    if (!isRecord(part) || typeof part.jsonPath !== "string") malformed();
    const { jsonPath, stringValue, numberValue, boolValue, nullValue, willContinue } = part;
    if (willContinue !== undefined && typeof willContinue !== "boolean") malformed();
    const count = [stringValue, numberValue, boolValue, nullValue].filter((value) => value !== undefined).length;
    if (count > 1 || (willContinue && stringValue === undefined)) malformed();
    if (this.stringPath || stringValue !== undefined) {
      if (this.stringPath && this.stringPath !== jsonPath) malformed();
      if (stringValue === undefined ? count !== 0 : typeof stringValue !== "string") malformed();
      const prefix = this.stringPath ? "" : this.position(jsonPath, "") + '"';
      this.stringPath = willContinue ? jsonPath : undefined;
      return prefix + JSON.stringify(stringValue ?? "").slice(1, -1) + (willContinue ? "" : '"');
    }
    if (count === 0) {
      const marker = jsonPath.slice(-2);
      if (marker !== "[]" && marker !== "{}") malformed();
      return this.position(jsonPath.slice(0, -2), marker);
    }
    const prefix = this.position(jsonPath, "");
    if (typeof boolValue === "boolean") return prefix + JSON.stringify(boolValue);
    if (Number.isFinite(numberValue)) return prefix + JSON.stringify(numberValue);
    if (nullValue === null || nullValue === "NULL_VALUE") return prefix + "null";
    return malformed();
  }

  private closeTo(depth: number): string {
    let suffix = "";
    while (this.stack.length > depth) {
      const container = this.stack.pop();
      if (container) suffix += "keys" in container ? "}" : "]";
    }
    return suffix;
  }

  private position(path: string, marker: string): string {
    if (!path.startsWith("$.")) malformed();
    const keys: Key[] = ["$"];
    const segment = /\.([^.[\]{}]+)|\[(0|[1-9]\d*)\]/y;
    let schema: unknown = this.schema;
    segment.lastIndex = 1;
    while (segment.lastIndex < path.length) {
      // Vertex does not escape a dot in a filename. In a scalar map the entire suffix is the key.
      if (isRecord(schema) && !schema.properties && isRecord(schema.additionalProperties)
        && /^(string|number|integer|boolean|null)$/.test(String(schema.additionalProperties.type))) {
        if (path[segment.lastIndex] !== ".") malformed();
        keys.push(path.slice(segment.lastIndex + 1));
        break;
      }
      const match = segment.exec(path);
      if (!match) malformed();
      const key = match[1] ?? Number(match[2]);
      keys.push(key);
      if (isRecord(schema)) {
        schema = typeof key === "number" ? schema.items
          : isRecord(schema.properties) && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      }
    }

    let depth = 1;
    while (depth < keys.length && this.stack[depth]?.key === keys[depth]) depth++;
    // A suffix after descendants closes their container. With no descendants it denotes an empty value.
    if (depth === keys.length) {
      const container = this.stack[depth - 1];
      if (!container || marker !== ("keys" in container ? "{}" : "[]")) malformed();
      return this.closeTo(depth - 1);
    }
    let prefix = this.closeTo(depth);
    for (; depth < keys.length; depth++) {
      const parent = this.stack[depth - 1];
      const key = keys[depth];
      if (!parent || key === undefined) malformed();
      if ("keys" in parent) {
        if (typeof key !== "string" || parent.keys.has(key)) malformed();
        if (parent.keys.size) prefix += ",";
        parent.keys.add(key);
        prefix += JSON.stringify(key) + ":";
      } else {
        if (key !== parent.length) malformed();
        if (parent.length) prefix += ",";
        parent.length++;
      }
      const next = keys[depth + 1];
      if (typeof next === "number") {
        prefix += "[";
        this.stack.push({ key, length: 0 });
      } else if (next !== undefined) {
        prefix += "{";
        this.stack.push({ key, keys: new Set() });
      }
    }
    return prefix + marker;
  }
}
