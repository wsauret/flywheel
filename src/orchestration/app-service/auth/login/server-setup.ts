import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Redacted } from "effect";
import { Log } from "../../../../infra/diagnostics/log.js";
import { isRecord } from "../../../../infra/guards/record.js";
import { unsetVariableReason, type KeyResolver } from "../../../../infra/providers/auth/resolve-key.js";
import { apiKeyReference } from "../../../../infra/providers/auth/store/api-key-reference.js";
import { AUTH_STORE_FILE } from "../../../../infra/providers/auth/store/auth-store-types.js";
import type { RequestHeaders } from "../../../../infra/providers/llm/access/model-listing.js";
import { customProviderById, type ConfigProviderApi, type ConfigProviderSection } from "../../../../infra/providers/llm/custom-provider-registry.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import type { CatalogDiscovery } from "../../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import type { ServerAddResult, ServerSuggestion } from "../../../../protocol/auth/auth-login-protocol-types.js";
import { endpointModelIds, fetchEndpointModels, probeEndpointRoute, type EndpointRouteAnswer } from "../../../agent-runtime/llm/custom-provider-modules.js";
import { catalogCredentialProviderIds } from "../../../module-contract/module-composition.js";
import { escapeTomlString, hasInlineTableAncestor, quoteTomlKey, removeSemanticSubtree, upsertSemanticAssignment } from "../../../config/config-assignment.js";
import { isConfigProviderId, PROVIDER_ID_RULE, type ConfigProviderSections } from "../../../config/custom-providers.js";
import type { RuntimeConfigOwner } from "../../../config/runtime-config-owner.js";

const log = Log.create({ service: "server-setup" });

/** The usual ports of self-hosted engines, in the order the suggestion prefers them, with the id an entry on that
 *  port takes. */
const ENGINE_PORTS: readonly { readonly port: string; readonly id: string }[] = [
  { port: "11434", id: "ollama" },
  { port: "1234", id: "lmstudio" },
  { port: "8080", id: "llamacpp" },
  { port: "8000", id: "vllm" },
];
/** The id of an entry whose address names neither a usual port nor a host that gives an id. */
const UNNAMED_ID = { local_providers: "local", custom_providers: "custom" } as const satisfies { readonly [section in ConfigProviderSection]: string };
/** The longest id taken from a host name, so that a suffix such as `-2` still fits the id rule. */
const MAX_HOST_ID_LENGTH = 28;
/** Labels under which a country registers names, as in `corp.co.uk`. */
const REGISTRY_LABELS: ReadonlySet<string> = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);
/** How long the suggestion waits for each usual port, across every base URL it tries there. A local server answers
 *  its model list at once, and the person waits for the slowest port before the field fills. */
const SUGGESTION_DEADLINE_MS = 500;

/** One `GET <baseUrl>/models`. The production listing is `fetchEndpointModels`; a test injects its own. */
type EndpointModelListing = (baseUrl: string, signal: AbortSignal, headers?: RequestHeaders) => Promise<CatalogDiscovery>;
/** One empty request to the route of `api`. The production probe is `probeEndpointRoute`; a test injects its own. */
type EndpointRouteProbe = (baseUrl: string, api: ConfigProviderApi, signal: AbortSignal, headers?: RequestHeaders) => Promise<EndpointRouteAnswer>;

/** The API key that a person gave for a server, and the auth profile that receives it. */
export interface ServerCredential {
  readonly apiKey: Redacted.Redacted<string>;
  /** Absent, the active profile receives the key. */
  readonly profileId?: string;
}

/** An auth profile of the account. */
interface ServerKeyProfile {
  readonly displayName: string;
  readonly directory: string;
}

export interface ServerSetupDeps {
  readonly config: Pick<RuntimeConfigOwner, "mutateProviderTables" | "snapshot">;
  readonly listModels?: EndpointModelListing;
  readonly probeRoute?: EndpointRouteProbe;
  /** Turns the entered key into the key that a request sends. */
  readonly resolveKey: KeyResolver;
  /** Stores the key of a new entry through the ordinary login. Resolves with the reason when it stored nothing. */
  readonly saveKey: (providerId: string, credential: ServerCredential) => Promise<string | undefined>;
  /** Every auth profile of the account: they share flywheel.toml, so a key in any of them keeps its entry. */
  readonly profiles: () => readonly ServerKeyProfile[];
}

/** The one owner of adding and removing servers, which are the entries of [local_providers] and [custom_providers]
 *  (ARCH-PROVIDERS-089). The TUI and the web client reach it through the runtime protocol and the CLI calls it
 *  directly; each writes through the config owner it is given, so a resident runtime publishes the change to its
 *  subscribers. */
export interface ServerSetup {
  /** Normalizes `address`, asks the server for its model list and for the API that it serves, and writes an entry with
   *  the `base_url` that answered: under [local_providers], or with a credential under [custom_providers], whose key
   *  the ordinary login then stores. Saves nothing, and says why, when the address is invalid, the server does not
   *  answer with an OpenAI-compatible model list, the address is configured already, the explicit `id` is invalid or
   *  taken, or the key cannot be stored. The result has `needsKey` when the server asks for a key, or refuses this
   *  one. */
  add(address: string, id?: string, credential?: ServerCredential): Promise<ServerAddResult>;
  /** Removes the entry; every byte outside its table stays as it was. `section` is the table of the entry; without it,
   *  the one table that holds the id. An unknown id, or an entry whose key an auth profile still holds or can hold,
   *  writes nothing. */
  remove(id: string, section?: ConfigProviderSection): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  /** Asks each usual engine port of this machine at once and returns the first, in port order, that answers with
   *  a model list. */
  suggest(): Promise<ServerSuggestion>;
}

export function createServerSetup(deps: ServerSetupDeps): ServerSetup {
  const listModels = deps.listModels ?? fetchEndpointModels;
  const probeRoute = deps.probeRoute ?? probeEndpointRoute;
  return {
    add: async (address, requestedId, credential) => {
      const section = credential === undefined ? "local_providers" : "custom_providers";
      const candidates = baseUrlCandidates(address);
      const engine = candidates.ok ? engineOf(candidates.port) : "other";
      const refuse = (outcome: string, error: string): ServerAddResult => {
        log.info("server-add-refused", { outcome, engine, section });
        return { ok: false, error };
      };
      /** The server wants a key, or another one than this: the client asks for it and adds again. */
      const askForKey = (outcome: string, error: string): ServerAddResult => {
        refuse(outcome, error);
        return { ok: false, error, needsKey: true };
      };
      /** Asks for a key, unless an entry already names the server: then the person would enter the key for nothing. */
      const unauthorized = (baseUrl: string, status: number): ServerAddResult => {
        const existing = entryAt(deps.config.snapshot().config, baseUrl);
        if (existing !== undefined) return refuse("duplicate", duplicateText(baseUrl, existing));
        return credential === undefined
          ? askForKey("needs-key", `${baseUrl} needs an API key (HTTP ${status}).`)
          : askForKey("key-refused", `${baseUrl} refused this API key (HTTP ${status}).`);
      };
      if (!candidates.ok) return refuse("invalid-address", candidates.error);
      if (requestedId !== undefined && !isConfigProviderId(requestedId)) return refuse("invalid-id", `"${requestedId}" cannot be used: ${PROVIDER_ID_RULE}`);
      // An address with one base URL can be refused as configured before the probe, so a stopped server does not hide
      // the entry that already names it. The locked edit below checks again against the bytes it replaces.
      const [only, ...others] = candidates.baseUrls;
      const configured = only !== undefined && others.length === 0 ? entryAt(deps.config.snapshot().config, only) : undefined;
      if (configured !== undefined) return refuse("duplicate", duplicateText(only ?? "", configured));
      let headers: RequestHeaders | undefined;
      if (credential !== undefined) {
        const entered = Redacted.value(credential.apiKey).trim();
        if (entered === "") return askForKey("key-empty", "Enter the API key of the server.");
        const key = await deps.resolveKey(entered, { again: true });
        if (key === undefined) {
          const reference = apiKeyReference(entered);
          return askForKey("key-unresolved", reference?.kind === "variable" ? unsetVariableReason(reference.name) : "The command did not give an API key.");
        }
        // Provider-call adapter: the key is unwrapped only into the header, which holds visible ASCII alone.
        const token = Redacted.value(key);
        if (!/^[\x21-\x7e]+$/.test(token)) return askForKey("key-malformed", "This API key holds a space or another character that no API key has.");
        headers = { Authorization: `Bearer ${token}` };
      }
      const signal = new AbortController().signal;
      const found = await probe(candidates.baseUrls, listModels, signal, headers);
      if (!found.ok) return found.unauthorized === undefined ? refuse("unreachable", found.error) : unauthorized(found.unauthorized.baseUrl, found.unauthorized.status);
      const api = await servedApi(found.baseUrl, probeRoute, signal, headers);
      if (api === "unauthorized") return unauthorized(found.baseUrl, 401);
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
          const engineId = ENGINE_PORTS.find(({ port }) => port === candidates.port)?.id;
          const host = hostId(found.baseUrl);
          // A usual port tells the engine of a self-hosted server. An endpoint with a key is known by its host.
          id = freeId((credential === undefined ? engineId ?? host : host ?? engineId) ?? UNNAMED_ID[section], taken);
        }
        return appendTable(source, section, id, found.baseUrl, api);
      });
      if (refusal !== undefined) return refuse(refusal.outcome, refusal.error);
      if (!written.ok) return refuse("write-failed", `Flywheel could not save flywheel.toml: ${written.error.message}`);
      if (credential !== undefined) {
        const failure = await deps.saveKey(id, credential).catch(errorMessage);
        if (failure !== undefined) {
          const undone = await deps.config.mutateProviderTables((source) => withoutTable(source, section, id));
          return refuse("key-not-stored", undone.ok ? failure : `${failure} Flywheel also could not remove [${section}.${id}] from flywheel.toml: ${undone.error.message}`);
        }
      }
      log.info("server-added", { id, engine, section, api, modelCount: found.models.length });
      return { ok: true, id, baseUrl: found.baseUrl, models: found.models };
    },
    remove: async (id, requestedSection) => {
      const keyed = await keyedProfile(id, deps.profiles());
      let refusal: { readonly outcome: string; readonly error: string } | undefined;
      const written = await deps.config.mutateProviderTables((source, tables) => {
        const section = (["local_providers", "custom_providers"] as const).find((candidate) => (requestedSection ?? candidate) === candidate && Object.hasOwn(tables[candidate], id));
        if (section === undefined) refusal = { outcome: "unknown-id", error: `flywheel.toml has no server "${id}".` };
        else if (section === "custom_providers" && keyed !== undefined) refusal = keyed.readable
          ? { outcome: "holds-key", error: `"${id}" still has its API key in the ${keyed.displayName} profile. ${customProviderById(id) === undefined ? "Fix its entry in flywheel.toml first, then disconnect it" : "Disconnect it"} there in Authentication, or run flywheel auth logout --provider ${id} with FLYWHEEL_AUTH_PROFILE set to "${keyed.displayName}", then remove it.` }
          : { outcome: "keys-unreadable", error: `Flywheel cannot read the saved keys of the ${keyed.displayName} profile, so "${id}" can still have its API key there. Repair the ${AUTH_STORE_FILE} of that profile, then remove the server.` };
        else return withoutTable(source, section, id);
        return undefined;
      });
      const error = refusal?.error ?? (written.ok ? undefined : `Flywheel could not save flywheel.toml: ${written.error.message}`);
      log.info("server-remove-decided", { id, outcome: refusal?.outcome ?? (error === undefined ? "removed" : "write-failed") });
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

/** The first profile that holds a key for `id`, or whose saved keys cannot be read and so can hold one. It looks for the
 *  bare id, because a misconfigured entry installs no provider that would decode its key. The files are read without
 *  blocking, because a removal runs on the project loop. */
async function keyedProfile(id: string, profiles: readonly ServerKeyProfile[]): Promise<{ readonly displayName: string; readonly readable: boolean } | undefined> {
  for (const { displayName, directory } of profiles) {
    let saved: unknown;
    try {
      saved = JSON.parse(await readFile(join(directory, AUTH_STORE_FILE), "utf8"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      // The parse error can quote a key, so only the fact that the file is unreadable leaves here.
      return { displayName, readable: false };
    }
    if (!isRecord(saved)) return { displayName, readable: false };
    if (Object.hasOwn(saved, id)) return { displayName, readable: true };
  }
  return undefined;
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
  | { readonly ok: false; readonly error: string; readonly unauthorized?: { readonly baseUrl: string; readonly status: number } };

/** The API that the server at `baseUrl` serves: Responses only when it lacks the Chat Completions route and has the
 *  other, else Chat Completions, also when a probe got no answer. `unauthorized` when a route asks for a key or
 *  refuses this one, as a server does that lists its models to anyone. */
async function servedApi(baseUrl: string, probeRoute: EndpointRouteProbe, signal: AbortSignal, headers: RequestHeaders | undefined): Promise<ConfigProviderApi | "unauthorized"> {
  const chat = await probeRoute(baseUrl, "chat-completions", signal, headers);
  if (chat !== "missing") return chat === "unauthorized" ? chat : "chat-completions";
  const responses = await probeRoute(baseUrl, "responses", signal, headers);
  if (responses === "unauthorized") return responses;
  return responses === "present" ? "responses" : "chat-completions";
}

/** The first candidate that answers with a model list that the catalog accepts. Every candidate is tried, because a
 *  server can refuse or redirect one path and serve the next. When none answers, the reason is the one that helps the
 *  person most: a refusal, then a model list that cannot be used, then an HTTP error, then an answer that is no model
 *  list, then no answer. */
async function probe(baseUrls: readonly string[], listModels: EndpointModelListing, signal: AbortSignal, headers?: RequestHeaders): Promise<ProbeResult> {
  let best: ProbeFailure | undefined;
  for (const baseUrl of baseUrls) {
    const url = `${baseUrl}/models`;
    const discovery = await listModels(baseUrl, signal, headers);
    const models = discovery.kind === "rows" ? endpointModelIds(discovery.rows) : undefined;
    if (models !== undefined) return { ok: true, baseUrl, models };
    const failure = discovery.kind === "rows" ? { rank: 1, error: `${url} returned a model list that Flywheel cannot use, such as an id with control characters or one that is too long.` } : failureOf(baseUrl, discovery);
    if (best === undefined || failure.rank < best.rank) best = failure;
  }
  return { ok: false, error: best?.error ?? "", ...(best?.unauthorized === undefined ? {} : { unauthorized: best.unauthorized }) };
}

/** Why one candidate gave no model list. A lower rank helps the person more, so the probe reports it first. */
interface ProbeFailure { readonly rank: number; readonly error: string; readonly unauthorized?: { readonly baseUrl: string; readonly status: number } }

function failureOf(baseUrl: string, discovery: CatalogDiscovery): ProbeFailure {
  const url = `${baseUrl}/models`;
  if (discovery.kind === "auth-invalid") return { rank: 0, error: `${url} refused the request.`, unauthorized: { baseUrl, status: discovery.status ?? 401 } };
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

/** An id from the host name of `baseUrl`: its registered name, so `https://llm.corp.example` gives `corp`, or its only
 *  label. Undefined for this machine, an IP address, and a name that the id rule does not take. */
function hostId(baseUrl: string): string | undefined {
  const { hostname } = new URL(baseUrl);
  if (hostname === "localhost" || hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return undefined;
  const labels = hostname.split(".").filter((label) => label !== "");
  const name = labels.length > 2 && REGISTRY_LABELS.has(labels.at(-2) ?? "") ? labels.at(-3) : labels.at(-2) ?? labels[0];
  const id = name?.toLowerCase().slice(0, MAX_HOST_ID_LENGTH) ?? "";
  return isConfigProviderId(id) ? id : undefined;
}

function freeId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** The source with the entry added. Under an inline table of its section the entry goes inside it. Otherwise one
 *  table is appended after a blank line, in the file's own line ending, and it ends with a newline only when the file
 *  did, so `withoutTable` can restore the file exactly. */
function appendTable(source: string, section: ConfigProviderSection, id: string, baseUrl: string, api: ConfigProviderApi): string {
  const fields = [`base_url = "${escapeTomlString(baseUrl)}"`, ...(api === "chat-completions" ? [] : [`api = "${api}"`])];
  if (hasInlineTableAncestor(source, [section, id])) return upsertSemanticAssignment(source, [section, id], `{ ${fields.join(", ")} }`);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const table = [`[${section}.${quoteTomlKey(id)}]`, ...fields].join(eol);
  if (source.length === 0) return `${table}${eol}`;
  return source.endsWith("\n") ? `${source}${eol}${table}${eol}` : `${source}${eol}${eol}${table}`;
}

/** The source without the entry `id` of `section`, wherever and in whatever form the file states it. Only the entry's own
 *  lines go, except at the end of the file, where an add puts a table: there the blank line before the table goes
 *  too, and the file keeps its own final newline, or its lack of one. */
function withoutTable(source: string, section: ConfigProviderSection, id: string): string {
  const next = removeSemanticSubtree(source, [section, id]);
  if (!source.startsWith(next)) return next;
  const lineEnd = (text: string) => text.endsWith("\r\n") ? 2 : text.endsWith("\n") ? 1 : 0;
  let end = next;
  const last = lineEnd(end);
  if (last > 0 && lineEnd(end.slice(0, -last)) > 0) end = end.slice(0, -last);
  if (!source.endsWith("\n")) end = end.slice(0, end.length - lineEnd(end));
  return end;
}
