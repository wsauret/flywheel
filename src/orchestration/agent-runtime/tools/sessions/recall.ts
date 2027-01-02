import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import type { RuntimeTool, RuntimeToolInput, ToolContext, ToolResult } from "../types.js";
import {
  parseRecallTime,
  RECALL_EXPAND_MAX,
  RECALL_LIST_PAGE_SIZE,
  RECALL_RANGE_DEFAULT_COUNT,
  RECALL_RANGE_MAX_COUNT,
  RECALL_READ_DEFAULT_LIMIT,
  RECALL_READ_MAX_LIMIT,
  RECALL_ROLES,
  RECALL_SEARCH_DEFAULT_RESULTS,
  RECALL_SEARCH_MAX_RESULTS,
  recallSearchPageSize,
  type RecallAction,
  type RecallEntryReference,
  type RecallInput,
  type RecallPort,
  type RecallResult,
  type RecallRole,
  type RecallScope,
} from "../../../../protocol/transcript/conversation-recall.js";
import { formatRecallChats, formatRecallOutput } from "./recall/format-recall.js";
import { normalizeRecallScope } from "./recall/recall-scope.js";
import { isOneOf } from "../../../../infra/guards/is-one-of.js";

const RECALL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["search", "list", "read"], description: "search (with query), list (the project's root chats, newest first), or read (expand or from). Inferred when absent." },
    query: { type: "string", description: "2 to 4 key words, not a question. In lineage and all scope any word matches; in project scope every word must." },
    expand: { type: "array", maxItems: RECALL_EXPAND_MAX, items: { anyOf: [{ type: "number" }, { type: "string" }] }, description: "Entry ids, or the integers shown after # by a search in the same scope." },
    from: { anyOf: [{ type: "number" }, { type: "string" }], description: "Entry id or # coordinate to read on from, in order." },
    count: { type: "number", description: `Entries to read from 'from'. Default ${RECALL_RANGE_DEFAULT_COUNT}, max ${RECALL_RANGE_MAX_COUNT}.` },
    offset: { type: "number", description: "UTF-16 offset for expanded reads. Default: 0." },
    limit: { type: "number", description: `Search: results per page. Default ${RECALL_SEARCH_DEFAULT_RESULTS}, max ${RECALL_SEARCH_MAX_RESULTS}. Expand and from: UTF-16 units per entry. Default ${RECALL_READ_DEFAULT_LIMIT}, max ${RECALL_READ_MAX_LIMIT}.` },
    page: { type: "number", description: "Result page, from 1." },
    scope: { type: "string", enum: ["lineage", "all", "project"], description: "lineage (default): the active branch. all: every branch. project: the project's root chats." },
    conversation: { type: "string", description: "Session ID of a root chat in this project, to search or read its active branch. For expand or from after a project search, use the session ID shown on the hit." },
    since: { type: "string", description: "YYYY-MM-DD, or a date-time with a zone: search or list only from then." },
    until: { type: "string", description: "As `since`, but only until then; a date includes that day." },
    roles: { type: "array", items: { type: "string", enum: RECALL_ROLES }, description: "Search only these roles. Default: every role, or user and assistant in project scope." },
    match: { type: "string", enum: ["all", "any"], description: "all: every word must match. any: one word is enough." },
  },
} as const;

export function createRecallTool(recall: RecallPort): RuntimeTool {
  return {
    name: "recall",
    action: "search",
    isConcurrencySafe: true,
    // Keep the historical lookup policy with the tool that root chats can use (PI-AGENT-145, PI-AGENT-171).
    description: "Search and read conversation history, including turns that compaction removed. Use it before you redo work. " +
      "Before you answer about earlier work, check the original evidence. If it is not already in context, read a known entry directly with expand or search for it. " +
      "Check for later corrections. Distinguish attempted actions from confirmed results. Search before you say that you cannot find a historical fact. " +
      "Current-state questions and routine resumption do not require a search. " +
      "Search with 2 to 4 key words. Results show each entry's id, #coordinate, and the text around its match; expand reads entries by either one, and from with count reads on from one. " +
      "Scope project searches the project's earlier chats, action list lists them, and conversation reads one of them.",
    inputSchema: RECALL_INPUT_SCHEMA,
    // The fields of `RecallResult`; a refusal rejects.
    scriptResult: { type: "{ hits: Array<{ index: number; entryId: string; role: string; summary?: string; snippet?: string; text?: string; offset?: number; totalLength?: number; nextOffset?: number; files?: string[]; sessionId?: string; sessionTitle?: string; timestamp?: string }>; totalMatches?: number; hasMore?: boolean; nextIndex?: number; invalidExpand?: Array<number | string>; conversation?: { sessionId: string; title?: string }; chats?: Array<{ sessionId: string; title?: string; createdAt?: string; lastActivityAt: string; excerpt?: string; entryId?: string; snippet?: string }>; totalChats?: number }" },
    async execute(input: RuntimeToolInput, context: ToolContext): Promise<ToolResult> {
      return executeRecallTool(recall, input, context.signal);
    },
  };
}

async function executeRecallTool(recall: RecallPort, input: RuntimeToolInput, signal: AbortSignal | undefined): Promise<ToolResult> {
  const parsed = parseRecallInput(input);
  if ("error" in parsed) return { content: parsed.error, outcome: "error" };
  const result = await awaitWithAbortSignal(recall(parsed), signal);
  if (result.refusal !== undefined) return { content: result.refusal, outcome: "error" };
  return { ...recallText(parsed, result), scriptValue: result };
}

function recallText(parsed: ParsedRecallInput, result: RecallResult): ToolResult {
  if (result.chats !== undefined) return { content: listRecallResult(parsed, result), outcome: "ok" };
  const conversation = result.conversation ? `From session:${result.conversation.sessionId}${result.conversation.title ? ` "${result.conversation.title}"` : ""}\n\n` : "";
  const query = parsed.query?.trim();
  if (query) return searchRecallResult(parsed, query, result, conversation);
  if (parsed.from !== undefined || parsed.expand.length > 0) return readRecallResult(parsed, result, conversation);
  return recentRecallResult(parsed.scope, result, conversation);
}

type ParsedRecallInput = RecallInput & {
  expand: RecallEntryReference[]
  page: number
  offset: number
}

function parseRecallInput(input: RuntimeToolInput): ParsedRecallInput | { error: string } {
  if (input.query !== undefined && typeof input.query !== "string") return { error: "recall query must be a string." };
  if (input.scope !== undefined && input.scope !== "lineage" && input.scope !== "all" && input.scope !== "project") return { error: "recall scope must be 'lineage', 'all', or 'project'." };
  if (input.action !== undefined && !isRecallAction(input.action)) return { error: "recall action must be 'search', 'list', or 'read'." };
  if (input.expand !== undefined && !Array.isArray(input.expand)) return { error: "recall expand must be an array." };
  const rawExpand = input.expand ?? [];
  if (rawExpand.length > RECALL_EXPAND_MAX) return { error: `recall expand accepts at most ${RECALL_EXPAND_MAX} references.` };
  if (!rawExpand.every(isRecallReference)) return { error: "recall expand must contain only non-negative integer coordinates or non-empty durable entry IDs." };
  if (input.from !== undefined && !isRecallReference(input.from)) return { error: "recall from must be a non-negative integer coordinate or a non-empty durable entry ID." };
  if (input.count !== undefined && !isIntegerInRange(input.count, 1, RECALL_RANGE_MAX_COUNT)) return { error: `recall count must be an integer from 1 through ${RECALL_RANGE_MAX_COUNT}.` };
  if (input.page !== undefined && !isIntegerInRange(input.page, 1)) return { error: "recall page must be a positive integer." };
  if (input.offset !== undefined && !isIntegerInRange(input.offset, 0)) return { error: "recall offset must be a non-negative integer." };
  if (input.limit !== undefined && !isIntegerInRange(input.limit, 1, RECALL_READ_MAX_LIMIT)) {
    return { error: `recall limit must be an integer from 1 through ${RECALL_READ_MAX_LIMIT}.` };
  }
  if (input.conversation !== undefined && (typeof input.conversation !== "string" || sessionIdOf(input.conversation) === "")) return { error: "recall conversation must be a session id." };
  for (const bound of ["since", "until"] as const) {
    const value = input[bound];
    if (value !== undefined && (typeof value !== "string" || parseRecallTime(value) === undefined)) return { error: `recall ${bound} must be an ISO date (YYYY-MM-DD) or a date-time with a zone, such as 2026-12-04T10:00:00Z.` };
  }
  const roles = input.roles;
  if (roles !== undefined && (!Array.isArray(roles) || roles.length === 0 || !roles.every(isRecallRole))) {
    return { error: `recall roles must list some of ${RECALL_ROLES.join(", ")}.` };
  }
  if (input.match !== undefined && input.match !== "all" && input.match !== "any") return { error: "recall match must be 'all' or 'any'." };
  return {
    scope: normalizeRecallScope(input.scope),
    ...(isRecallAction(input.action) ? { action: input.action } : {}),
    ...(typeof input.query === "string" ? { query: input.query } : {}),
    ...(typeof input.conversation === "string" ? { conversation: sessionIdOf(input.conversation) } : {}),
    ...(isRecallReference(input.from) ? { from: input.from } : {}),
    ...(typeof input.count === "number" ? { count: input.count } : {}),
    ...(typeof input.since === "string" ? { since: input.since } : {}),
    ...(typeof input.until === "string" ? { until: input.until } : {}),
    ...(Array.isArray(roles) && roles.every(isRecallRole) ? { roles } : {}),
    ...(input.match === "all" || input.match === "any" ? { match: input.match } : {}),
    expand: rawExpand,
    page: typeof input.page === "number" ? input.page : 1,
    offset: typeof input.offset === "number" ? input.offset : 0,
    ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
  };
}

/** A hit names its chat as `session:<id>`, so an id copied from one is accepted. */
function sessionIdOf(conversation: string): string {
  return conversation.trim().replace(/^session:/, "");
}

function isIntegerInRange(value: unknown, minimum: number, maximum = Number.POSITIVE_INFINITY): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function isRecallReference(value: unknown): value is RecallEntryReference {
  return (typeof value === "number" && Number.isInteger(value) && value >= 0)
    || (typeof value === "string" && value.length > 0);
}

function isRecallAction(value: unknown): value is RecallAction {
  return value === "search" || value === "list" || value === "read";
}

function isRecallRole(value: unknown): value is RecallRole {
  return isOneOf(RECALL_ROLES, value);
}

function readRecallResult(parsed: ParsedRecallInput, result: RecallResult, conversation: string): ToolResult {
  if (result.invalidExpand && result.invalidExpand.length > 0) {
    const where = conversation ? "that session's active branch" : parsed.scope === "all" ? "this session" : "active lineage";
    return { content: `Cannot ${parsed.from === undefined ? "expand" : "read from"} references outside ${where}: ${result.invalidExpand.join(", ")}`, outcome: "ok" };
  }
  const next = result.nextIndex === undefined ? "" : `\n--- More follows: use from:${result.nextIndex}${conversation ? " with the same conversation" : ""} ---`;
  return { content: recentRecallResult(parsed.scope, result, conversation).content + next, outcome: "ok" };
}

function searchRecallResult({ scope, page, limit }: ParsedRecallInput, query: string, result: RecallResult, conversation: string): ToolResult {
  const pageSize = recallSearchPageSize(limit);
  // A page starts after the results of the pages before it, so the next page needs the same limit.
  const nextPage = `page:${page + 1}${limit === undefined ? "" : ` with limit:${pageSize}`}`;
  const scopeSuffix = scope === "lineage" ? "" : ` (scope: ${scope})`;
  if (result.hasMore !== undefined) {
    const header = `Page ${page}${scopeSuffix}`;
    const footer = result.hasMore ? `\n--- Use ${nextPage} for more results ---` : "";
    return { content: conversation + formatRecallOutput(result.hits, query, header) + footer, outcome: "ok" };
  }
  const total = result.totalMatches ?? result.hits.length;
  const totalPages = Math.ceil(total / pageSize);
  const header = totalPages > 1 ? `Page ${page}/${totalPages} (${total} total matches${scopeSuffix})` : `${total} matches${scopeSuffix}`;
  const footer = page < totalPages ? `\n--- Use ${nextPage}${scope === "all" ? " with scope:'all'" : ""} for more results ---` : "";
  return { content: conversation + formatRecallOutput(result.hits, query, header) + footer, outcome: "ok" };
}

function recentRecallResult(scope: RecallScope, result: RecallResult, conversation: string): ToolResult {
  const output = conversation + (scope === "all" ? "Scope: all\n\n" : "") + formatRecallOutput(result.hits);
  return { content: output, outcome: "ok" };
}

function listRecallResult(parsed: ParsedRecallInput, result: RecallResult): string {
  const chats = result.chats ?? [];
  const first = (parsed.page - 1) * RECALL_LIST_PAGE_SIZE;
  const header = result.totalChats !== undefined
    ? `Sessions ${chats.length === 0 ? 0 : first + 1}-${first + chats.length} of ${result.totalChats}, newest first:`
    : `Sessions matching "${parsed.query?.trim() ?? ""}", best first (page ${parsed.page}):`;
  const more = result.hasMore === true || (result.totalChats !== undefined && first + chats.length < result.totalChats);
  return formatRecallChats(chats, header) + (more ? `\n--- Use page:${parsed.page + 1} for more sessions ---` : "");
}
