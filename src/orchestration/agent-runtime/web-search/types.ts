/**
 * Shared vocabulary of the web retrieval surface: the command the `web` tool
 * authors, the normalized response every provider returns, and the provider
 * contract the selector composes. Providers differ in where retrieval state
 * lives (ChatGPT keeps it server-side; Exa uses the client-side retrieval
 * store), but they present one command language so the tool advertises one
 * schema regardless of backend.
 */

import { WEB_OPERATION_KINDS, type WebOperationKind } from "../../../infra/substrate/output/tools/web-call.js";

export type WebSearchProviderId = "chatgpt" | "exa";

export type ResponseLength = "short" | "medium" | "long";

export interface WebSearchQuery {
  q: string;
  /** Restrict results to pages published within this many days. */
  recency?: number;
  /** Restrict results to these domains. */
  domains?: readonly string[];
}

/** One retrieval command. `ref_id`s (e.g. "turn0search0") resolve against
 *  earlier commands of the same session; `open.ref_id` also accepts a fully
 *  qualified URL. */
export interface WebSearchCommand {
  search_query?: readonly WebSearchQuery[];
  open?: ReadonlyArray<{ ref_id: string; lineno?: number }>;
  click?: ReadonlyArray<{ ref_id: string; id: number }>;
  find?: ReadonlyArray<{ ref_id: string; pattern: string }>;
  response_length?: ResponseLength;
}

/** One operation of a command, named by the list that holds it. */
export type WebOperation = {
  [Kind in WebOperationKind]: { readonly kind: Kind } & NonNullable<WebSearchCommand[Kind]>[number]
}[WebOperationKind];

/** Every operation of a command in the order of `WEB_OPERATION_KINDS`, and in list order within one kind. */
export function webOperations(command: WebSearchCommand): readonly WebOperation[] {
  const operations = {
    search_query: (command.search_query ?? []).map((operation) => ({ kind: "search_query" as const, ...operation })),
    open: (command.open ?? []).map((operation) => ({ kind: "open" as const, ...operation })),
    find: (command.find ?? []).map((operation) => ({ kind: "find" as const, ...operation })),
    click: (command.click ?? []).map((operation) => ({ kind: "click" as const, ...operation })),
  };
  return WEB_OPERATION_KINDS.flatMap<WebOperation>((kind) => operations[kind]);
}

/** How one operation ended, in the same form from every provider (ARCH-TOOLS-071). */
export interface WebOperationOutcome {
  readonly operation: WebOperation;
  /** The title and URL of the page that an open, find, or click reached, as far as the provider states them. A failed
   *  operation keeps the URL when it is known. */
  readonly title?: string;
  readonly url?: string;
  /** Why the operation failed, without a final period. Absent when it worked, a search without hits included. */
  readonly failure?: string;
}

/** The failure of an operation whose `ref_id` names no page, whichever provider resolves it. */
export const UNKNOWN_REFERENCE = "the reference is not known in this session. Use a ref_id from earlier results, or a full URL";

export interface WebSearchResult {
  refId?: string;
  title?: string;
  url?: string;
  snippet?: string;
}

export interface WebSearchResponse {
  /** Rendered document content for open/click/find operations. */
  output?: string;
  /** Page text without the provider's navigation instructions or failed-page sections. */
  displayOutput?: string;
  results: readonly WebSearchResult[];
  /** One outcome for each operation of the command, in the order of `webOperations`. */
  outcomes: readonly WebOperationOutcome[];
}

interface WebSearchRunOptions {
  /** Stable retrieval identity: the scope `ref_id`s resolve in, whichever
   *  side of the wire holds that state. */
  retrievalSessionId: string;
  signal?: AbortSignal;
}

/** The retrieval surface the exposure planner and the `web` tool consume.
 *  `available()` is read per plan, so credentials that land mid-session take
 *  effect on the next request without a restart. */
export interface WebSearchPort {
  available(): boolean;
  /** Why web search is not available and what the person does about it. A provider that only needs to be connected
   *  states nothing. */
  unavailableReason?(): string | undefined;
  /** Runs every operation. A failed operation is an outcome of the response, so it never discards the others. Rejects
   *  only when no operation could be tried or the signal aborts. */
  run(command: WebSearchCommand, options: WebSearchRunOptions): Promise<WebSearchResponse>;
}

/** One provider behind the capability: the selector picks among these. */
export interface WebSearchProvider extends WebSearchPort {
  readonly id: WebSearchProviderId;
}

export class WebSearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSearchError";
  }
}
