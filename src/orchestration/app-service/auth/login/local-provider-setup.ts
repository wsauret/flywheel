import { Log } from "../../../../infra/diagnostics/log.js";
import type { CatalogDiscovery } from "../../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import type { LocalProviderAddResult, LocalProviderSuggestion } from "../../../../protocol/auth/auth-login-protocol-types.js";
import { endpointModelIds, fetchEndpointModels } from "../../../agent-runtime/llm/custom-provider-modules.js";
import { catalogCredentialProviderIds } from "../../../module-contract/module-composition.js";
import { escapeTomlString, hasInlineTableAncestor, quoteTomlKey, removeSemanticSubtree, upsertSemanticAssignment } from "../../../config/config-assignment.js";
import { isConfigProviderId, PROVIDER_ID_RULE, type ConfigProviderSections } from "../../../config/custom-providers.js";
import type { RuntimeConfigOwner } from "../../../config/runtime-config-owner.js";

const log = Log.create({ service: "local-providers" });

/** The usual ports of self-hosted engines, in the order the suggestion prefers them, with the id an entry on that
 *  port takes. */
const ENGINE_PORTS: readonly { readonly port: string; readonly id: string }[] = [
  { port: "11434", id: "ollama" },
  { port: "1234", id: "lmstudio" },
  { port: "8080", id: "llamacpp" },
  { port: "8000", id: "vllm" },
];
const OTHER_ENGINE_ID = "local";
/** How long the suggestion waits for each usual port, across every base URL it tries there. A local server answers
 *  its model list at once, and the person waits for the slowest port before the field fills. */
const SUGGESTION_DEADLINE_MS = 500;

/** One `GET <baseUrl>/models`. The production listing is `fetchEndpointModels`; a test injects its own. */
export type EndpointModelListing = (baseUrl: string, signal: AbortSignal) => Promise<CatalogDiscovery>;

export interface LocalProviderSetupDeps {
  readonly config: Pick<RuntimeConfigOwner, "mutateProviderTables" | "snapshot">;
  readonly listModels?: EndpointModelListing;
}

/** The one owner of adding and removing [local_providers] entries (ARCH-PROVIDERS-089). The TUI and the web client
 *  reach it through the runtime protocol and the CLI calls it directly; each writes through the config owner it is
 *  given, so a resident runtime publishes the change to its subscribers. Nothing goes into the auth store. */
export interface LocalProviderSetup {
  /** Normalizes `address`, asks the server for its model list, and writes `[local_providers.<id>]` with the
   *  `base_url` that answered. Writes nothing, and says why, when the address is invalid, the server does not answer
   *  with an OpenAI-compatible model list, the address is configured already, or the explicit `id` is invalid or
   *  taken. */
  add(address: string, id?: string): Promise<LocalProviderAddResult>;
  /** Removes `[local_providers.<id>]`; every byte outside that table stays as it was. An id that names no
   *  [local_providers] entry writes nothing. */
  remove(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  /** Asks each usual engine port of this machine at once and returns the first, in port order, that answers with
   *  a model list. */
  suggest(): Promise<LocalProviderSuggestion>;
}

export function createLocalProviderSetup(deps: LocalProviderSetupDeps): LocalProviderSetup {
  const listModels = deps.listModels ?? fetchEndpointModels;
  return {
    add: async (address, requestedId) => {
      const candidates = baseUrlCandidates(address);
      const engine = candidates.ok ? engineOf(candidates.port) : "other";
      const refuse = (outcome: string, error: string): LocalProviderAddResult => {
        log.info("local-provider-add-refused", { outcome, engine });
        return { ok: false, error };
      };
      if (!candidates.ok) return refuse("invalid-address", candidates.error);
      if (requestedId !== undefined && !isConfigProviderId(requestedId)) return refuse("invalid-id", `"${requestedId}" cannot be used: ${PROVIDER_ID_RULE}`);
      // An address with one base URL can be refused as configured before the probe, so a stopped server does not hide
      // the entry that already names it. The locked edit below checks again against the bytes it replaces.
      const [only, ...others] = candidates.baseUrls;
      const configured = only !== undefined && others.length === 0 ? entryAt(deps.config.snapshot().config, only) : undefined;
      if (configured !== undefined) return refuse("duplicate", duplicateText(only ?? "", configured));
      const found = await probe(candidates.baseUrls, listModels, new AbortController().signal);
      if (!found.ok) return refuse("unreachable", found.error);
      let refusal: { readonly outcome: string; readonly error: string } | undefined;
      let id = "";
      const written = await deps.config.mutateProviderTables((source, tables) => {
        const existing = entryAt(tables, found.baseUrl);
        if (existing !== undefined) {
          refusal = { outcome: "duplicate", error: duplicateText(found.baseUrl, existing) };
          return undefined;
        }
        const taken = takenIds(tables);
        if (requestedId !== undefined) {
          const reason = takenReason(requestedId, tables);
          if (reason !== undefined) {
            refusal = { outcome: "id-taken", error: reason };
            return undefined;
          }
          id = requestedId;
        } else {
          id = freeId(ENGINE_PORTS.find(({ port }) => port === candidates.port)?.id ?? OTHER_ENGINE_ID, taken);
        }
        return appendTable(source, id, found.baseUrl);
      });
      if (refusal !== undefined) return refuse(refusal.outcome, refusal.error);
      if (!written.ok) return refuse("write-failed", `Flywheel could not save flywheel.toml: ${written.error.message}`);
      log.info("local-provider-added", { id, engine, modelCount: found.models.length });
      return { ok: true, id, baseUrl: found.baseUrl, models: found.models };
    },
    remove: async (id) => {
      let refusal: string | undefined;
      const written = await deps.config.mutateProviderTables((source, tables) => {
        if (Object.hasOwn(tables.local_providers, id)) return withoutTable(source, id);
        refusal = Object.hasOwn(tables.custom_providers, id)
          ? `"${id}" is a [custom_providers] entry. Edit flywheel.toml to remove it.`
          : `flywheel.toml has no [local_providers.${id}] entry.`;
        return undefined;
      });
      const error = refusal ?? (written.ok ? undefined : `Flywheel could not save flywheel.toml: ${written.error.message}`);
      log.info("local-provider-remove-decided", { id, outcome: error === undefined ? "removed" : refusal === undefined ? "write-failed" : "unknown-id" });
      return error === undefined ? { ok: true } : { ok: false, error };
    },
    suggest: async () => {
      const answers = await Promise.all(ENGINE_PORTS.map(async ({ port }) => {
        const address = `http://localhost:${port}`;
        const candidates = baseUrlCandidates(address);
        if (!candidates.ok) return undefined;
        try {
          return (await probe(candidates.baseUrls, listModels, AbortSignal.timeout(SUGGESTION_DEADLINE_MS))).ok ? address : undefined;
        } catch {
          // The deadline aborts the request, which rejects with the abort reason: this port did not answer.
          return undefined;
        }
      }));
      return { address: answers.find((address) => address !== undefined) ?? null };
    },
  };
}

type BaseUrlCandidates =
  | { readonly ok: true; readonly baseUrls: readonly string[]; readonly port: string }
  | { readonly ok: false; readonly error: string };

/** The base URLs to try for a typed address, in order. An address without a scheme is http. An address without a
 *  path is tried at `/v1` first, where Ollama, LM Studio, llama.cpp, and vLLM serve, and then as typed; an explicit
 *  path is used as typed. */
function baseUrlCandidates(address: string): BaseUrlCandidates {
  const trimmed = address.trim();
  if (trimmed.length === 0) return { ok: false, error: "Enter the address of the server, such as http://localhost:11434." };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return { ok: false, error: `"${trimmed}" is not a valid address.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "Only http and https addresses are supported." };
  const root = `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/+$/u, "");
  return { ok: true, baseUrls: path === "" ? [`${root}/v1`, root] : [`${root}${path}`], port: url.port };
}

function engineOf(port: string): string {
  return ENGINE_PORTS.find((engine) => engine.port === port)?.id ?? "other";
}

type ProbeResult =
  | { readonly ok: true; readonly baseUrl: string; readonly models: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** The first candidate that answers with a model list that the catalog accepts. Every candidate is tried, because a
 *  server can refuse or redirect one path and serve the next. When none answers, the reason is the one that helps the
 *  person most: a refusal, then a model list that cannot be used, then an HTTP error, then an answer that is no model
 *  list, then no answer. */
async function probe(baseUrls: readonly string[], listModels: EndpointModelListing, signal: AbortSignal): Promise<ProbeResult> {
  let best: ProbeFailure | undefined;
  for (const baseUrl of baseUrls) {
    const url = `${baseUrl}/models`;
    const discovery = await listModels(baseUrl, signal);
    const models = discovery.kind === "rows" ? endpointModelIds(discovery.rows) : undefined;
    if (models !== undefined) return { ok: true, baseUrl, models };
    const failure = discovery.kind === "rows" ? { rank: 1, error: `${url} returned a model list that Flywheel cannot use, such as an id with control characters or one that is too long.` } : failureOf(url, discovery);
    if (best === undefined || failure.rank < best.rank) best = failure;
  }
  return { ok: false, error: best?.error ?? "" };
}

/** Why one candidate gave no model list. A lower rank helps the person more, so the probe reports it first. */
interface ProbeFailure { readonly rank: number; readonly error: string }

function failureOf(url: string, discovery: CatalogDiscovery): ProbeFailure {
  if (discovery.kind === "auth-invalid") return { rank: 0, error: `${url} refused the request (HTTP ${discovery.status ?? 401}). A server that needs an API key belongs under [custom_providers].` };
  if (discovery.kind !== "failed") return { rank: 3, error: `${url} did not return a model list.` };
  switch (discovery.reason) {
    case "http": return { rank: 2, error: discovery.status === undefined ? `${url} answered with a redirect, which Flywheel does not follow. Enter the address it redirects to.` : `${url} answered HTTP ${discovery.status}.` };
    case "oversized": return { rank: 1, error: `${url} returned a model list that is too large.` };
    case "malformed": return { rank: 3, error: `${url} did not return an OpenAI-compatible model list.` };
    case "timeout": return { rank: 4, error: `${url} did not answer in time.` };
    case "transport": return { rank: 5, error: `Could not connect to ${url}. Check that the server is running and the address is right.` };
  }
}

function duplicateText(baseUrl: string, existing: string): string {
  return `${baseUrl} is already configured as [${existing}].`;
}

/** The section-qualified id of an entry that already serves `baseUrl`. */
function entryAt(tables: ConfigProviderSections, baseUrl: string): string | undefined {
  for (const section of ["local_providers", "custom_providers"] as const) {
    const id = Object.entries(tables[section]).find(([, entry]) => comparableUrl(entry.base_url) === comparableUrl(baseUrl))?.[0];
    if (id !== undefined) return `${section}.${id}`;
  }
  return undefined;
}

function comparableUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return value.replace(/\/+$/u, "");
  }
}

function takenIds(tables: ConfigProviderSections): ReadonlySet<string> {
  return new Set([...catalogCredentialProviderIds(), ...Object.keys(tables.custom_providers), ...Object.keys(tables.local_providers)]);
}

function takenReason(id: string, tables: ConfigProviderSections): string | undefined {
  if (catalogCredentialProviderIds().includes(id)) return `"${id}" is the id of a built-in provider. Choose another id.`;
  const section = (["local_providers", "custom_providers"] as const).find((candidate) => Object.hasOwn(tables[candidate], id));
  return section === undefined ? undefined : `[${section}.${id}] already exists in flywheel.toml. Choose another id.`;
}

function freeId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** The source with the entry added. Under an inline `local_providers` table the entry goes inside it. Otherwise one
 *  table is appended after a blank line, in the file's own line ending, and it ends with a newline only when the file
 *  did, so `withoutTable` can restore the file exactly. */
function appendTable(source: string, id: string, baseUrl: string): string {
  const value = `"${escapeTomlString(baseUrl)}"`;
  if (hasInlineTableAncestor(source, ["local_providers", id])) return upsertSemanticAssignment(source, ["local_providers", id], `{ base_url = ${value} }`);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const table = `[local_providers.${quoteTomlKey(id)}]${eol}base_url = ${value}`;
  if (source.length === 0) return `${table}${eol}`;
  return source.endsWith("\n") ? `${source}${eol}${table}${eol}` : `${source}${eol}${eol}${table}`;
}

/** The source without `[local_providers.<id>]`, wherever and in whatever form the file states it. Only the entry's own
 *  lines go, except at the end of the file, where an add puts a table: there the blank line before the table goes
 *  too, and the file keeps its own final newline, or its lack of one. */
function withoutTable(source: string, id: string): string {
  const next = removeSemanticSubtree(source, ["local_providers", id]);
  if (!source.startsWith(next)) return next;
  const lineEnd = (text: string) => text.endsWith("\r\n") ? 2 : text.endsWith("\n") ? 1 : 0;
  let end = next;
  const last = lineEnd(end);
  if (last > 0 && lineEnd(end.slice(0, -last)) > 0) end = end.slice(0, -last);
  if (!source.endsWith("\n")) end = end.slice(0, end.length - lineEnd(end));
  return end;
}
