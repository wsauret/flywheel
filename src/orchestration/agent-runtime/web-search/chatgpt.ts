/**
 * ChatGPT-backed web search provider.
 *
 * Talks to the ChatGPT backend's standalone search endpoint, authenticated
 * with the ChatGPT OAuth credential Flywheel already owns. Retrieval and all cross-call ref
 * state run server-side, and no model tokens are spent.
 *
 * Boundary contract: this is an external boundary in both directions. The
 * endpoint is undocumented and may change or refuse at any time, so responses
 * are normalized permissively and every failure surfaces as a WebSearchError
 * with a message the model can act on. Only the command the model authored is
 * sent - never conversation history, files, or prompts. The access token
 * stays Redacted until the fetch call.
 */

import { Redacted } from "effect";
import { replaceCredentialInstance } from "../../../infra/providers/auth/store/auth-store-mutations.js";
import { loadAuthStoreWithDiagnostics } from "../../../infra/providers/auth/store/auth-store.js";
import { isCredentialCollection, type CredentialCollection, type CredentialSlotClassifier } from "../../../infra/providers/auth/store/auth-store-types.js";
import { canonicalSubscriptionAccount, type ProviderConnection } from "../../../infra/providers/auth/auth-context.js";
import { isRecord } from "../../../infra/guards/record.js";
import { readJsonValue } from "../../../infra/providers/llm/json-parse.js";
import { CHATGPT_BACKEND_API_BASE, credentialToStoredTokens, storedTokensToCredential } from "../../../infra/providers/auth/openai/openai-auth-types.js";
import { createChatGPTTokenAccessor, getConnectionChatGPTTokenAccessor } from "../llm/adapters/openai/openai-chatgpt.js";
import { postJson } from "./http.js";
import { UNKNOWN_REFERENCE, webOperations, WebSearchError, type WebOperation, type WebOperationOutcome, type WebSearchCommand, type WebSearchProvider, type WebSearchResponse, type WebSearchResult } from "./types.js";

const SEARCH_ENDPOINT = `${CHATGPT_BACKEND_API_BASE}/alpha/search`;
/** The backend serves this alpha endpoint only to a client user agent that it recognizes. */
const CLIENT_USER_AGENT = "codex-cli/0.147.0-alpha.6.5";
/** The payload requires a model name; retrieval behavior does not vary by it
 *  and no model inference is billed. */
const PAYLOAD_MODEL = "gpt-4o";

interface ExternalResponseObject {
  [field: string]: unknown;
}
export interface ChatGptWebSearchOverrides {
  /** Test seam. */
  fetchImpl?: typeof fetch;
  /** Transient-retry pause; tests shrink it so retries stay fast. */
  retryDelayMs?: number;
}

const ONE_ACCOUNT = "ChatGPT web search requires exactly one saved ChatGPT account; disconnect the others in /auth";

function storedAccounts(authDir: string, classifySlot: CredentialSlotClassifier): CredentialCollection {
  try {
    const value = loadAuthStoreWithDiagnostics(authDir, undefined, classifySlot).store.chatgpt;
    return isCredentialCollection(value) ? value : [];
  } catch {
    return [];
  }
}

function standaloneAccessor(accounts: CredentialCollection, authDir: string, classifySlot: CredentialSlotClassifier) {
  const [selected] = accounts;
  if (accounts.length !== 1 || selected?.credential.type !== "oauth") return undefined;
  return createChatGPTTokenAccessor({
    seed: credentialToStoredTokens(selected.credential),
    persistence: "profile",
    compareAndSet: (expected, next) => replaceCredentialInstance(
      "chatgpt",
      selected.id,
      storedTokensToCredential(expected),
      storedTokensToCredential(next),
      authDir,
      classifySlot,
    ),
  });
}

export function createChatGptWebSearch(authDir: string, classifySlot: CredentialSlotClassifier, overrides?: ChatGptWebSearchOverrides, connection?: ProviderConnection): WebSearchProvider {
  const account = connection === undefined ? undefined : canonicalSubscriptionAccount(connection, "chatgpt");
  const credential = account?.credential.type === "oauth" ? account.credential : undefined;
  const stored = connection === undefined ? storedAccounts(authDir, classifySlot) : [];
  const accountCount = connection === undefined ? stored.length : connection.subscriptionCredentials.get("chatgpt")?.length ?? 0;
  const tokenAccessor = connection
    ? credential && account ? getConnectionChatGPTTokenAccessor(connection, account.instanceId, (expected, next) => replaceCredentialInstance(
      "chatgpt",
      account.instanceId,
      storedTokensToCredential(expected),
      storedTokensToCredential(next),
      connection.authDir,
      classifySlot,
    )) : undefined
    : standaloneAccessor(stored, authDir, classifySlot);
  return {
    id: "chatgpt",

    available: () => {
      if (connection) return credential !== undefined;
      return tokenAccessor !== undefined;
    },

    unavailableReason: () => accountCount > 1 ? ONE_ACCOUNT : undefined,

    async run(command, options) {
      const tokens = await (tokenAccessor?.fresh({ caller: "web search" }) ?? Promise.resolve(null)).catch((error) => {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WebSearchError(`ChatGPT authentication failed: ${detail}`);
      });
      if (tokens === null) {
        throw new WebSearchError(ONE_ACCOUNT);
      }
      const response = await postJson(SEARCH_ENDPOINT, {
        headers: {
          Authorization: `Bearer ${Redacted.value(tokens.accessToken)}`,
          "Content-Type": "application/json",
          "User-Agent": CLIENT_USER_AGENT,
          ...(tokens.accountId !== undefined ? { "ChatGPT-Account-ID": tokens.accountId } : {}),
        },
        body: JSON.stringify({ id: options.retrievalSessionId, model: PAYLOAD_MODEL, commands: command }),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(overrides?.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
        ...(overrides?.retryDelayMs !== undefined ? { retryDelayMs: overrides.retryDelayMs } : {}),
      });

      if (response.status === 401 || response.status === 403) {
        throw new WebSearchError("the ChatGPT login was rejected; ask the user to run /auth and sign in to ChatGPT again");
      }
      if (response.status === 429) {
        throw new WebSearchError("the search backend rate-limited this account; wait before searching again");
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new WebSearchError(`search backend returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
      }
      const responseBody: unknown = await response.json().catch(() => null);
      if (!isRecord(responseBody)) {
        throw new WebSearchError("the search backend returned an unreadable response body");
      }
      return normalizeResponse(command, responseBody);
    },
  };
}

/** Permissive external-boundary normalization: keep the fields that read as
 *  results, drop the rest. The caller has already proven the body is a
 *  record; an unrecognized shape is an empty response, not a crash. */
function normalizeResponse(command: WebSearchCommand, record: ExternalResponseObject): WebSearchResponse {
  const results: WebSearchResult[] = [];
  if (Array.isArray(record.results)) {
    for (const item of record.results) {
      if (!isRecord(item)) continue;
      const entry = item;
      const result: WebSearchResult = {
        ...(typeof entry.ref_id === "string" ? { refId: entry.ref_id } : {}),
        ...(typeof entry.title === "string" ? { title: entry.title } : {}),
        ...(typeof entry.url === "string" ? { url: entry.url } : {}),
        ...(typeof entry.snippet === "string" ? { snippet: entry.snippet } : {}),
      };
      if (Object.keys(result).length > 0) results.push(result);
    }
  }
  const output = typeof record.output === "string" ? record.output : "";
  // The backend joins page sections with 80 hyphens immediately after the last line.
  // The matching view in results already names the page. Only its body belongs below the hits.
  const failed = new Set(results.filter(failedPage).map(result => result.refId));
  const displayOutput = output.split(/-{80}\n/).flatMap(section => {
    const citation = section.match(/^[^\n]*\n\u{e200}cite\u{e202}(turn\d+view\d+)\u{e201}[^\n]*\n?/u);
    if (!citation) return [section];
    return failed.has(citation[1]) ? [] : [section.slice(citation[0].length)];
  }).join("\n\n");
  return {
    ...(output.length > 0 ? { output, displayOutput } : {}),
    results: results.filter((result) => !failedPage(result)),
    outcomes: operationOutcomes(command, results, output),
  };
}

/** The backend answers 200 for a page that it could not read, and marks it only by this title on an entry without a URL. */
function failedPage(result: WebSearchResult): boolean {
  return result.title === "Internal Error" && result.url === undefined;
}

/** The head of one page's section in `output`: the ref id that the backend minted for the open, find, or click, the rest
 *  of its citation line, which states the call, and the line after it. The ref stands between the backend's private-use
 *  citation marks. A search hit has another kind of ref. */
const PAGE_SECTION = /\u{e202}(turn\d+view\d+)\u{e201}(.*\n?.*)/gu;

/** One outcome for each operation. Each page operation has one view entry in `results` and one section in `output`,
 *  which states the call that it answers. A search, and an operation that the response states nothing about, worked:
 *  the backend fails a whole request with its HTTP status. */
function operationOutcomes(command: WebSearchCommand, results: readonly WebSearchResult[], output: string): WebOperationOutcome[] {
  const sections = new Map(Array.from(output.matchAll(PAGE_SECTION), ([, ref = "", section = ""]) => [ref, section]));
  const operations = webOperations(command);
  const unanswered: WebOperation[] = operations.filter((operation) => operation.kind !== "search_query");
  const answers = new Map<WebOperation, Omit<WebOperationOutcome, "operation">>();
  for (const result of results) {
    if (result.refId === undefined || !/^turn\d+view\d+$/.test(result.refId)) continue;
    const section = sections.get(result.refId) ?? "";
    const operation = answeredOperation(unanswered, section);
    if (operation === undefined) break;
    unanswered.splice(unanswered.indexOf(operation), 1);
    answers.set(operation, failedPage(result) ? pageFailure(result, section) : {
      ...(result.title ? { title: result.title } : {}),
      ...(result.url ? { url: result.url } : {}),
    });
  }
  return operations.map((operation) => ({ operation, ...answers.get(operation) }));
}

/** The operation that a section answers: the one whose arguments it states, as in
 *  `Source: open({"ref_id":"turn0search0","lineno":null})`, else the first of the kind it states, because entries of one
 *  kind keep the order of the call. A section that states no kind answers the first operation that is left. */
function answeredOperation(operations: readonly WebOperation[], section: string): WebOperation | undefined {
  const source = /Source: (?:open|find|click)\((\{.*\})\)/.exec(section)?.[1];
  const stated = source === undefined ? undefined : readJsonValue(source)?.value;
  const kind = /(?:Source: |Unable to resolve )(open|find|click)\b/.exec(section)?.[1];
  const sameKind = operations.filter((operation) => operation.kind === kind);
  const matches = (operation: WebOperation) => {
    const fields: ExternalResponseObject = { ...operation };
    return isRecord(stated) && Object.entries(stated).every(([name, value]) => value === null || fields[name] === value);
  };
  return sameKind.find(matches) ?? sameKind[0] ?? operations[0];
}

/** Why the backend could not read a page, and the page's URL when the section states it. */
function pageFailure(result: WebSearchResult, section: string): Omit<WebOperationOutcome, "operation"> {
  const url = /^URL (\S+) is not accessible/m.exec(section)?.[1];
  if (url !== undefined) return { url, failure: "the page is not accessible" };
  if (result.snippet?.includes("invalid ref_id")) return { failure: UNKNOWN_REFERENCE };
  return { failure: result.snippet ?? "the page could not be read" };
}
