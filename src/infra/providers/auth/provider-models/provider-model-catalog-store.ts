import type { CatalogCanonicalRow, CatalogLimits } from "../../model-catalog-rows.js";
import { validateCanonicalRows } from "../../model-catalog-rows.js";
import type { ProviderModelAccessOutcome, ProviderModelAccessOutcomes } from "../auth-context.js";
import type { AuthProfileAccess } from "../store/auth-profile-store.js";
import { type AccessProviderAccountIdentity, type AccountLineage, accessProviderAccountKey } from "../provider-account.js";
import { ContainedFileTooLargeError } from "../../../platform/files/descriptor-directory/descriptor-directory-contract.js";
import { Log } from "../../../diagnostics/log.js";

const log = Log.create({ service: "provider-model-catalog-store" });
const FILE_NAME = "provider-model-catalogs.json";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ACCOUNTS = 128;
const MAX_IDENTITY_BYTES = 1024;

const VERSION = 6;

/** The document as the file holds it. An entry is decoded only when it is read, so a write puts back unchanged what
 *  this build cannot read. */
interface CatalogDocument extends UnknownObject {
  readonly accounts: readonly unknown[];
}

/** One account entry whose account and lineage this build can read. `held` is the entry as the file holds it. */
interface SavedEntry extends AccountLineage {
  readonly held: UnknownObject;
}

/** What a served request proved that one account refuses for one wire model: the model itself, or every context
 *  window above `contextLimit`, which is the window the account grants. */
export type ModelRefusal =
  | { readonly kind: "model" }
  | { readonly kind: "extended-context"; readonly contextLimit: number };
/** A refusal and the time, in milliseconds since the epoch, at which a request proved it. */
export type SavedModelRefusal = ModelRefusal & { readonly at: number };
export interface SavedModelRefusals { readonly [wireModelId: string]: SavedModelRefusal }

/** How long a saved refusal applies. An account can change what it grants without a new credential: the person
 *  turns on usage credits, changes the plan, or signs the CLI in as another account. After this time the model
 *  is offered again, and one refused request saves the refusal again. */
const MODEL_REFUSAL_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The refusals that still apply at `now`. A time far in the future, from a clock that moved back, also ends. */
export function liveModelRefusals(refusals: SavedModelRefusals, now: number): SavedModelRefusals {
  return Object.fromEntries(Object.entries(refusals).filter(([, refusal]) => Math.abs(now - refusal.at) < MODEL_REFUSAL_LIFETIME_MS));
}

/** Everything saved for one exact account lineage. `rows` is absent when no catalog is saved. A part that this build
 *  cannot read is absent too. */
export interface SavedProviderModels {
  readonly rows: readonly CatalogCanonicalRow[] | undefined;
  readonly audit: ProviderModelAudit | undefined;
  readonly refusals: SavedModelRefusals;
}

interface ProviderModelAudit {
  readonly candidateIds: readonly string[];
  readonly dueIds: readonly string[];
  readonly outcomes: ProviderModelAccessOutcomes;
  readonly generation: number;
}

const MAX_CANDIDATES = 512;

/** One open auth profile, and the reader of its accounts' current credential lineages. Only the caller knows the
 *  provider definitions that map an account to its credential, which can be a stored one or a login that another
 *  program owns. Every write calls the reader under the profile lock, so a credential that changed after the
 *  caller's capture refuses the write. */
export interface CatalogProfile {
  readonly access: AuthProfileAccess;
  readonly currentLineage: (account: AccessProviderAccountIdentity) => string | undefined;
}

function savedEntry(document: CatalogDocument, { account, lineage }: AccountLineage): SavedEntry | undefined {
  const key = accessProviderAccountKey(account);
  return document.accounts.map(decodeEntry).find((entry) => entry !== undefined && accessProviderAccountKey(entry.account) === key && entry.lineage === lineage);
}

/** The entries of every other account, as the file holds them. */
function otherEntries(document: CatalogDocument, account: AccessProviderAccountIdentity): readonly unknown[] {
  const key = accessProviderAccountKey(account);
  return document.accounts.filter((held) => {
    const entry = decodeEntry(held);
    return entry === undefined || accessProviderAccountKey(entry.account) !== key;
  });
}

/** Decodes one part of an entry. An unreadable part is absent evidence, and a warning names it. */
function readPart<Part>(access: AuthProfileAccess, { account, lineage, held }: SavedEntry, part: keyof SavedProviderModels, decode: (value: unknown) => Part | undefined): Part | undefined {
  const value = held[part];
  const decoded = value === undefined ? undefined : decode(value);
  reportUnreadable([access.authDirectory, accessProviderAccountKey(account), lineage, part], value !== undefined && decoded === undefined,
    "a part of the saved provider models is unreadable and treated as absent", { providerId: account.providerId, part });
  return decoded;
}

/** Reads the saved catalog, audit, and refusals of one exact account lineage with one read of the file. */
export function readSavedProviderModels(access: AuthProfileAccess, accountLineage: AccountLineage, limits: CatalogLimits): SavedProviderModels | undefined {
  const document = readDocument(access, limits);
  const entry = document && savedEntry(document, accountLineage);
  if (entry === undefined) return undefined;
  const rows = readPart(access, entry, "rows", (value) => decodeRows(value, limits));
  return { rows: rows?.length === 0 ? undefined : rows, audit: readPart(access, entry, "audit", decodeAudit), refusals: readPart(access, entry, "refusals", decodeRefusals) ?? {} };
}

/** The model ids that any saved account catalog of the profile lists, for every account and lineage that it holds,
 *  also of an account that is signed out now. An unreadable document or catalog lists none. */
export function savedProviderModelIds(access: AuthProfileAccess, limits: CatalogLimits): ReadonlySet<string> {
  const entries = readDocument(access, limits)?.accounts.flatMap((held) => decodeEntry(held) ?? []) ?? [];
  return new Set(entries.flatMap((entry) => readPart(access, entry, "rows", (value) => decodeRows(value, limits)) ?? []).map((row) => row.modelId));
}

/** Replaces the candidate basis without resetting settled outcomes: a candidate that the basis adds with no outcome
 *  becomes due, and a completed one stays settled. A refused one is checked again by every audit
 *  (`runAccessAudit`), and a manual recheck makes every candidate due. */
export async function writeProviderModelCandidates({ access, currentLineage }: CatalogProfile, accountLineage: AccountLineage, rows: readonly CatalogCanonicalRow[], candidateIds: readonly string[], limits: CatalogLimits, manual = false): Promise<boolean> {
  const { account, lineage } = accountLineage;
  const validated = validateCanonicalRows(rows, limits);
  if (validated.kind !== "valid" || candidateIds.length > MAX_CANDIDATES || new Set(candidateIds).size !== candidateIds.length || candidateIds.some((id) => !boundedIdentity(id))) return false;
  return access.withLock(() => {
    if (currentLineage(account) !== lineage) return false;
    const document = readDocument(access, limits);
    if (!document) return false;
    const saved = savedEntry(document, accountLineage);
    const previous = saved && readPart(access, saved, "audit", decodeAudit);
    const basis = [...candidateIds].sort();
    const changed = previous === undefined || basis.length !== previous.candidateIds.length || basis.some((id, index) => id !== previous.candidateIds[index]);
    if ((changed || manual) && previous?.generation === Number.MAX_SAFE_INTEGER) return false;
    const outcomes: ProviderModelAccessOutcomes = previous?.outcomes ?? {};
    const dueIds = manual ? [...basis] : basis.filter((id) => previous?.candidateIds.includes(id) === true
      ? previous.dueIds.includes(id)
      : outcomes[id] === undefined);
    const audit: ProviderModelAudit = { candidateIds: basis, dueIds, outcomes, generation: (previous?.generation ?? 0) + (changed || manual ? 1 : 0) };
    return writeEntry(access, document, accountLineage, { rows: validated.rows, audit }, limits);
  });
}

/**
 * Commits one conclusive result for the current audit generation, of a model that is due or of a refused model that
 * an audit checks again; stale results cannot alter a later audit. A refused model that now passes also ends the
 * saved refusal of its wire model that a request proved (PI-MODEL-066); a pass of a model that was not refused keeps
 * that refusal.
 */
export async function recordProviderModelAccess({ access, currentLineage }: CatalogProfile, accountLineage: AccountLineage, auditGeneration: number, modelId: string, wireModelId: string, outcome: ProviderModelAccessOutcome, limits: CatalogLimits): Promise<boolean> {
  return access.withLock(() => {
    if (currentLineage(accountLineage.account) !== accountLineage.lineage) return false;
    const document = readDocument(access, limits);
    if (!document) return false;
    const entry = savedEntry(document, accountLineage);
    const saved = entry && readPart(access, entry, "audit", decodeAudit);
    if (entry === undefined || saved === undefined) return false;
    const previous = saved.outcomes[modelId];
    if (saved.generation !== auditGeneration || (!saved.dueIds.includes(modelId) && previous !== "refused") || (outcome !== "completed" && outcome !== "refused")) return false;
    const audit: ProviderModelAudit = { ...saved, dueIds: saved.dueIds.filter((id) => id !== modelId), outcomes: { ...saved.outcomes, [modelId]: outcome } };
    const { [wireModelId]: ended, ...kept } = readPart(access, entry, "refusals", decodeRefusals) ?? {};
    const refusals = previous === "refused" && outcome === "completed" && ended !== undefined ? { refusals: kept } : {};
    return writeEntry(access, document, accountLineage, { audit, ...refusals }, limits);
  });
}

/**
 * Saves what a served request proved: the account lineage refuses one wire model, or its extended window. The
 * refusal replaces an earlier one of the same wire model, and refusals that no longer apply are dropped. An account
 * with no saved entry gets one that holds only the refusal. Returns false, and writes nothing, when the lineage is
 * no longer the account's current credential or the refusal is malformed.
 */
export async function recordProviderModelRefusal({ access, currentLineage }: CatalogProfile, accountLineage: AccountLineage, wireModelId: string, refusal: SavedModelRefusal, limits: CatalogLimits): Promise<boolean> {
  const { account, lineage } = accountLineage;
  if (!boundedIdentity(wireModelId) || decodeRefusal(refusal) === undefined) return false;
  return access.withLock(() => {
    if (currentLineage(account) !== lineage) return false;
    const document = readDocument(access, limits);
    if (!document) return false;
    const entry = savedEntry(document, accountLineage);
    const saved = entry && readPart(access, entry, "refusals", decodeRefusals);
    const live = Object.entries(liveModelRefusals(saved ?? {}, refusal.at)).filter(([id]) => id !== wireModelId);
    const refusals: SavedModelRefusals = Object.fromEntries([...live.slice(-(MAX_CANDIDATES - 1)), [wireModelId, refusal]]);
    return writeEntry(access, document, accountLineage, { refusals }, limits);
  });
}

/** Replaces the entry of one account. A part that `parts` does not name stays as the file holds it for the same
 *  lineage. An earlier credential lineage of the account can never be read again, so the new entry replaces it. */
function writeEntry(access: AuthProfileAccess, document: CatalogDocument, accountLineage: AccountLineage, parts: Partial<SavedProviderModels>, limits: CatalogLimits): boolean {
  const { account, lineage } = accountLineage;
  return writeAccounts(access, document, [...otherEntries(document, account), { account, lineage, rows: [], ...savedEntry(document, accountLineage)?.held, ...parts }], limits);
}

function writeAccounts(access: AuthProfileAccess, document: CatalogDocument, accounts: readonly unknown[], limits: CatalogLimits): boolean {
  if (accounts.length > MAX_ACCOUNTS) throw new Error("provider model catalog cache exceeds account limit");
  const encoded = JSON.stringify({ ...document, accounts });
  if (Buffer.byteLength(encoded) > Math.min(MAX_BYTES, limits.durableBytes)) throw new Error("provider model catalog cache exceeds durable byte limit");
  access.writeFile(FILE_NAME, encoded);
  return true;
}

/** Atomically replaces one exact account lineage after reading auth.json under the profile lock. */
export async function writeProviderModelCatalog(
  { access, currentLineage }: CatalogProfile,
  accountLineage: AccountLineage,
  rows: readonly CatalogCanonicalRow[],
  limits: CatalogLimits,
): Promise<boolean> {
  const { account, lineage } = accountLineage;
  const validated = validateCanonicalRows(rows, limits);
  if (validated.kind !== "valid" || validated.rows.length === 0) return false;
  return access.withLock(() => {
    if (currentLineage(account) !== lineage) return false;
    const document = readDocument(access, limits);
    if (!document) return false;
    return writeEntry(access, document, accountLineage, { rows: validated.rows }, limits);
  });
}

/** Deletes one rejected account lineage without removing the newer lineage of a reconnect. */
export async function deleteProviderModelCatalog(
  { access, currentLineage }: CatalogProfile,
  accountLineage: AccountLineage,
  limits: CatalogLimits,
): Promise<boolean> {
  const { account, lineage } = accountLineage;
  return access.withLock(() => {
    if (currentLineage(account) !== lineage) return false;
    const document = readDocument(access, limits);
    if (!document || savedEntry(document, accountLineage) === undefined) return false;
    const accounts = otherEntries(document, account);
    if (accounts.length === 0) access.removeFile(FILE_NAME);
    else writeAccounts(access, document, accounts, limits);
    return true;
  });
}

function decodeDocument(bytes: Buffer | undefined): CatalogDocument | undefined {
  if (!bytes) return { version: VERSION, accounts: [] };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  // The catalog is a cache: a retired version holds nothing, and the next listing writes the file again.
  if (typeof value.version === "number" && value.version < VERSION) return { version: VERSION, accounts: [] };
  if (value.version !== VERSION || !Array.isArray(value.accounts) || value.accounts.length > MAX_ACCOUNTS) return undefined;
  return { ...value, accounts: value.accounts };
}

function decodeEntry(held: unknown): SavedEntry | undefined {
  if (!isObject(held) || !boundedIdentity(held.lineage)) return undefined;
  const account = decodeAccount(held.account);
  return account && { account, lineage: held.lineage, held };
}

/** All rows of one account or none: a partial catalog would look like models that the account does not serve. */
function decodeRows(value: unknown, limits: CatalogLimits): readonly CatalogCanonicalRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const validated = validateCanonicalRows(value.map((row: unknown) => isObject(row) ? withoutInventedOutputLimit(row) : row), limits);
  return validated.kind === "valid" ? validated.rows : undefined;
}

/** The saved row without each output limit that no source states: an earlier build saved 4,096 there, and a request would
 *  send that number as its cap (ARCH-PROVIDERS-099). Compatibility: last written by v0.1.7. */
function withoutInventedOutputLimit(row: UnknownObject): UnknownObject {
  if (!Array.isArray(row.offerings)) return row;
  return { ...row, offerings: row.offerings.map((offering: unknown) => {
    if (!isObject(offering) || !isObject(offering.resolvedMetadata)) return offering;
    const { outputLimit: _invented, ...stated } = offering.resolvedMetadata;
    // Metadata without provider fields is a models.dev row, which states every field that it holds.
    const sourced = stated.providerFields === undefined
      || [stated.providerFields, stated.catalogFields].some((fields) => Array.isArray(fields) && fields.includes("outputLimit"));
    return sourced ? offering : { ...offering, resolvedMetadata: stated };
  }) };
}

function decodeAudit(value: unknown): ProviderModelAudit | undefined {
  if (!isObject(value) || Object.keys(value).some((key) => !["candidateIds", "dueIds", "outcomes", "generation"].includes(key)) || !Array.isArray(value.candidateIds) || !Array.isArray(value.dueIds) || !isObject(value.outcomes) || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1) return undefined;
  const candidates: unknown[] = value.candidateIds;
  const due: unknown[] = value.dueIds;
  if (candidates.length > MAX_CANDIDATES || due.length > candidates.length || !candidates.every(boundedIdentity) || !due.every(boundedIdentity)) return undefined;
  const candidateIds = candidates;
  const dueIds = due;
  const ids = new Set(candidateIds);
  if (ids.size !== candidateIds.length || new Set(dueIds).size !== dueIds.length || dueIds.some((id) => !ids.has(id))) return undefined;
  const outcomes: { [modelId: string]: ProviderModelAccessOutcome } = {};
  for (const [id, outcome] of Object.entries(value.outcomes)) {
    if (!boundedIdentity(id) || (outcome !== "completed" && outcome !== "refused")) return undefined;
    outcomes[id] = outcome;
  }
  return { candidateIds, dueIds, outcomes, generation: value.generation };
}

function decodeRefusals(value: unknown): SavedModelRefusals | undefined {
  if (!isObject(value) || Object.keys(value).length > MAX_CANDIDATES) return undefined;
  const refusals: { [wireModelId: string]: SavedModelRefusal } = {};
  for (const [id, raw] of Object.entries(value)) {
    const refusal = decodeRefusal(raw);
    if (!boundedIdentity(id) || refusal === undefined) return undefined;
    refusals[id] = refusal;
  }
  return refusals;
}

function decodeRefusal(value: unknown): SavedModelRefusal | undefined {
  if (!isObject(value) || typeof value.at !== "number" || !Number.isSafeInteger(value.at) || value.at < 0) return undefined;
  const keys = Object.keys(value);
  if (value.kind === "model" && keys.length === 2) return { kind: "model", at: value.at };
  if (value.kind !== "extended-context" || keys.length !== 3 || typeof value.contextLimit !== "number" || !Number.isSafeInteger(value.contextLimit) || value.contextLimit <= 0) return undefined;
  return { kind: "extended-context", contextLimit: value.contextLimit, at: value.at };
}

/** A document this reader cannot decode is absent evidence, never an error, but
 *  it is said out loud: silence here once hid a whole profile's catalogs. */
function readDocument(access: AuthProfileAccess, limits: CatalogLimits): CatalogDocument | undefined {
  let bytes: Buffer | undefined;
  let oversized = false;
  try {
    bytes = access.readFile(FILE_NAME, Math.min(MAX_BYTES, limits.durableBytes));
  } catch (error) {
    if (!(error instanceof ContainedFileTooLargeError)) throw error;
    oversized = true;
  }
  const document = oversized ? undefined : decodeDocument(bytes);
  reportUnreadable([access.authDirectory], document === undefined,
    "provider model catalog cache is unreadable and treated as absent", { oversized, bytes: bytes?.length });
  if (document !== undefined) {
    const unidentified = document.accounts.filter((held) => decodeEntry(held) === undefined).length;
    reportUnreadable([access.authDirectory, "account"], unidentified > 0,
      "saved provider models name an account that this build cannot read, and its entry is treated as absent", { part: "account", entries: unidentified });
  }
  return document;
}

/** The unreadable conditions that this process reported and that still last. */
const reported = new Set<string>();

/** Warns when a condition starts. Every read meets it again, so it is not reported again until a read finds it ended
 *  (ARCH-RUNTIME-077). */
function reportUnreadable(condition: readonly string[], unreadable: boolean, message: string, fields: UnknownObject): void {
  const key = JSON.stringify(condition);
  if (!unreadable) reported.delete(key);
  else if (!reported.has(key)) {
    reported.add(key);
    log.warn(message, fields);
  }
}

function decodeAccount(value: unknown): AccessProviderAccountIdentity | undefined {
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value);
  if (value.kind === "singleton" && keys.length === 2 && keys.includes("providerId") && boundedIdentity(value.providerId)) return { kind: "singleton", providerId: value.providerId };
  if (value.kind === "subscription" && keys.length === 3 && keys.includes("providerId") && keys.includes("instanceId") && boundedIdentity(value.providerId) && boundedIdentity(value.instanceId)) return { kind: "subscription", providerId: value.providerId, instanceId: value.instanceId };
  return undefined;
}

function boundedIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= MAX_IDENTITY_BYTES;
}

interface UnknownObject { readonly [key: string]: unknown }

function isObject(value: unknown): value is UnknownObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
