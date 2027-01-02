import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { Result, Schema } from "effect";
import { errorMessage } from "../../infra/diagnostics/error-message.js";
import { Log } from "../../infra/diagnostics/log.js";
import { configurationReferenceFile, globalConfigFile, projectSettingsFile } from "../../infra/platform/files/paths.js";
import { installedModules } from "../module-contract/module-catalog.js";
import { installedConfigSections } from "./schema/config-section.js";
import { decodeModuleSelection } from "./module-descriptor.js";
import { buildCustomProvidersFromConfig } from "./custom-providers.js";
import { readConfigAt, readConfigFile, withConfigOwnershipBlocking, type ConfigReadResult } from "./config-file.js";
import { configPath as displayConfigPath, configReference, configReferenceEntry, displayPath, type ConfigReferenceEntry } from "./schema/config-reference.js";
import { applyEnvOverrides } from "./env.js";
import { configRoleRetention } from "./roles.js";
import { headerReadingIds } from "../../protocol/client/session/header/header-composition.js";
import { isPromptSectionSwitch, PROMPT_SECTION_SWITCHES } from "../../protocol/settings/prompt-sections.js";
import { convertRetiredConfig, hasRetiredConfig, readUnconverted, withCurrentValues } from "./conversion/retired-config-tables.js";
import { accountTables, settingsUnderRoot, withProjectSettings, type SettingsProject } from "./project-settings.js";
import { CONFIG_DEFAULTS, type FlywheelConfig, installedConfigSchema } from "./schema/schema.js";
import { isPersistedSettingId, PERSISTED_SETTING_DEFINITIONS, projectSettingRowOfKey, type PersistedSettingId, type ProjectSettingRowId } from "./schema/setting-definitions.js";
import { isOneOf } from "../../infra/guards/is-one-of.js";

type ConfigErrorCode = "FILE_NOT_FOUND" | "FILE_READ_ERROR" | "PARSE_ERROR" | "VALIDATION";

export type ConfigDiagnostic =
  | { readonly kind: "setting"; readonly settingId: PersistedSettingId; readonly path: readonly string[]; readonly reason: "invalid-value" | "normalized-value" | "unknown-entry" }
  /** A project setting's problem belongs to that project's Settings only (ARCH-RUNTIME-086). */
  | { readonly kind: "project-setting"; readonly settingId: ProjectSettingRowId; readonly projectRoot: string; readonly reason: "invalid-value" | "unknown-entry" }
  | { readonly kind: "document"; readonly reason: "toml-syntax" | "unreadable" | "unmapped-setting"; readonly line?: number };

type Environment = { [K in string]: string | undefined };

type UnknownObject = { [K in string]: unknown };
interface DecodedConfigObject {
  readonly config: FlywheelConfig;
  readonly moduleError?: string;
}

export class ConfigLoadError extends Error {
  readonly _tag = "ConfigLoadError" as const;
  readonly code: ConfigErrorCode;
  readonly diagnostics: readonly ConfigDiagnostic[];

  constructor(message: string, code: ConfigErrorCode, diagnostics: readonly ConfigDiagnostic[] = []) {
    super(message);
    this.name = "ConfigLoadError";
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

interface LoadResult {
  config: FlywheelConfig;
  warnings: string[];
  /** Present when the file states a module selection this runtime cannot understand. */
  moduleError?: string;
  diagnostics: readonly ConfigDiagnostic[];
}

/** Loads the account's file, and beside it the settings of `project`. Throws for a fault of the account's file. A
 *  fault of the project's own file is a warning, and the project then has the defaults. */
export function loadConfig(
  configPath = "",
  env: Environment = process.env,
  userDataRoot = configPath ? dirname(resolve(configPath)) : resolve(homedir(), ".flywheel"),
  project?: SettingsProject,
): LoadResult {
  const text = configPath ? readCanonicalConfigFile(configPath, userDataRoot) : "";
  if (text === undefined) throw new ConfigLoadError(`Config file not found: ${resolve(configPath)}`, "FILE_NOT_FOUND");
  const result = decodeForProject(text, env, userDataRoot, configPath ? resolve(configPath) : undefined, project);
  publishWarnings(result.warnings);
  return result;
}

/** What the file of a project with its own settings states, which stands in the place of the project's tables in the
 *  account's file. `path` names that file in an error. */
interface ProjectSettingsText {
  readonly projectRoot: string;
  readonly path: string;
  readonly text: string;
}

/** Decode one canonical TOML document with the same environment overlay as the file loader. This seam is effect-free. */
export function decodeCanonicalConfigText(
  text: string,
  env: Environment = process.env,
  userDataRoot = resolve(homedir(), ".flywheel"),
  diagnosticPath?: string,
  project?: ProjectSettingsText,
): LoadResult {
  const warnings: string[] = [];
  const diagnostics: ConfigDiagnostic[] = [];
  const guide = configurationReferenceFile(userDataRoot);
  let raw = parseConfigText(text, guide, diagnosticPath);
  if (project !== undefined) {
    raw = withProjectSettings(raw, settingsUnderRoot(project.projectRoot, parseConfigText(project.text, guide, project.path)), project.projectRoot);
  }
  const envResult = applyEnvOverrides(env);
  if (envResult.errors.length > 0) {
    throw new ConfigLoadError(
      `Invalid environment overrides: ${envResult.errors.join(", ")}\n\nConfiguration reference: ${guide}`,
      "VALIDATION",
      [{ kind: "document", reason: "unmapped-setting" }],
    );
  }
  const { roles: _processRoles, ...ordinaryOverrides } = envResult.overrides;
  raw = deepMerge(raw, ordinaryOverrides);
  const decoded = decodeConfigObject(raw, warnings, guide, diagnostics, project?.projectRoot);
  if (warnings.length > 0 && diagnostics.length === 0) diagnostics.push({ kind: "document", reason: "unmapped-setting" });
  return { config: decoded.config, warnings, diagnostics: mergeDiagnostics(diagnostics), moduleError: decoded.moduleError };
}

/** The files of one configuration as they were read. `project` is there for a project with a settings file of its own. */
export interface ConfigReads {
  readonly account: ConfigReadResult;
  readonly project?: ConfigReadResult | undefined;
}

type DecodedFile = LoadResult | ConfigLoadError;

/** What each file gives. A fault of one file leaves the result of the other, and two valid files share one result. */
export interface DecodedConfigReads {
  readonly account: DecodedFile;
  readonly project?: DecodedFile;
}

const NOTHING_STATED: ConfigReadResult = { kind: "missing" };

/** The project's own settings file as it is now, or undefined for a project whose settings are in the account's file. */
export function readProjectSettings(project: SettingsProject | undefined): ConfigReadResult | undefined {
  return project?.settingsDir === undefined ? undefined : readConfigAt({ configPath: projectSettingsFile(project.settingsDir) });
}

/** Decodes the files together, because the project's choices refer to the account's definitions. Only when that fails,
 *  each file is decoded alone, which tells the faulty one from the other. */
export function decodeConfigReads(reads: ConfigReads, project: SettingsProject | undefined, env: Environment, userDataRoot?: string, accountPath?: string): DecodedConfigReads {
  if (project?.settingsDir === undefined || reads.project === undefined) return { account: attempt(() => decodeCanonicalConfigText(textOf(reads.account), env, userDataRoot, accountPath)) };
  const { projectRoot } = project;
  const path = projectSettingsFile(project.settingsDir);
  const decode = (account: ConfigReadResult, own: ConfigReadResult, environment: Environment): DecodedFile =>
    attempt(() => decodeCanonicalConfigText(textOf(account), environment, userDataRoot, accountPath, { projectRoot, path, text: textOf(own) }));
  const both = decode(reads.account, reads.project, env);
  if (!(both instanceof ConfigLoadError)) return { account: both, project: both };
  const account = decode(reads.account, NOTHING_STATED, env);
  const own = account instanceof ConfigLoadError ? decode(NOTHING_STATED, reads.project, {}) : both;
  // A parse error names the file itself.
  return { account, project: own instanceof ConfigLoadError && own.code !== "PARSE_ERROR" ? new ConfigLoadError(`${path}: ${own.message}`, own.code, own.diagnostics) : own };
}

function attempt(decode: () => LoadResult): DecodedFile {
  try {
    return decode();
  } catch (error) {
    return error instanceof ConfigLoadError ? error : new ConfigLoadError(errorMessage(error), "VALIDATION");
  }
}

function textOf(read: ConfigReadResult): string {
  if (read.kind === "failure") throw new ConfigLoadError("Config file was refused or unreadable.", "FILE_READ_ERROR", [{ kind: "document", reason: "unreadable" }]);
  return read.kind === "text" ? read.text : "";
}

/** One config from what the files give. What a faulty file would state comes from `fallback`. */
export function composeConfig({ account, project }: DecodedConfigReads, projectRoot: string | undefined, fallback: FlywheelConfig): FlywheelConfig {
  const configOf = (file: DecodedFile): FlywheelConfig => file instanceof ConfigLoadError ? fallback : file.config;
  const config = configOf(account);
  if (project === undefined || projectRoot === undefined || project === account) return config;
  // SAFETY: both sides are decoded configs, and the project's tables have the same type in each.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the tables of module sections are not in the type of the kernel's config
  return withProjectSettings(config, configOf(project), projectRoot) as FlywheelConfig;
}

/** One result for a reader that has no earlier config: it throws for the account's file and warns of the project's. */
function decodeForProject(text: string, env: Environment, userDataRoot: string, accountPath: string | undefined, project: SettingsProject | undefined): LoadResult {
  const decoded = decodeConfigReads({ account: { kind: "text", text }, project: readProjectSettings(project) }, project, env, userDataRoot, accountPath);
  if (decoded.account instanceof ConfigLoadError) throw decoded.account;
  if (!(decoded.project instanceof ConfigLoadError)) return decoded.account;
  return {
    ...decoded.account,
    config: composeConfig(decoded, project?.projectRoot, CONFIG_DEFAULTS),
    warnings: [...decoded.account.warnings, `WARNING: ${decoded.project.message}`],
    diagnostics: mergeDiagnostics(decoded.account.diagnostics, decoded.project.diagnostics),
  };
}

const log = Log.create({ service: "config" });

// A warning describes a standing condition of the config file, and loadConfig
// re-runs throughout a process. Deduplicate consecutive warning sets without
// persisting authored paths or identifiers in diagnostics.
let publishedWarningSet: string | undefined;

function publishWarnings(warnings: string[]): void {
  if (warnings.length === 0) {
    publishedWarningSet = undefined;
    return;
  }
  const identity = new Bun.CryptoHasher("sha256").update(warnings.join("\0")).digest("hex");
  if (publishedWarningSet === identity) return;
  publishedWarningSet = identity;
  log.warn("Configuration values were ignored or normalized", {
    code: "config-normalized",
    warningCount: warnings.length,
  });
}

/** Normalize tolerated external syntax, then strictly decode one external config object. `ownFileRoot` is the root of
 *  the project whose tables in `raw` come from its own settings file. */
export function decodeConfigObject(raw: UnknownObject, warnings: string[], guide: string, diagnostics: ConfigDiagnostic[] = [], ownFileRoot?: string): DecodedConfigObject {
  stripInactiveRoleKeys(raw, warnings);
  stripRetiredAccountAutoDelete(raw);
  const moduleError = normalizeCapabilityModules(raw, warnings, guide);
  normalizePersistentProcessPermission(raw, warnings, diagnostics);
  const decode = Schema.decodeUnknownResult(installedConfigSchema(), {
    errors: "all",
    onExcessProperty: "error",
    // The diagnostic states what the person wrote for a public setting, so the
    // issues keep the value they refuse; `safeFound` decides what is shown.
    reportInput: true,
  });
  let result = decode(raw);
  const schemaIssues = Result.isFailure(result) ? collectSchemaIssues(result.failure.issue) : [];
  // An entry of a project's own file can refer to a definition of the account's file, which can be faulty, not read
  // here, or changed by a release that does not know the project's file. So an entry there that the schema accepts is no
  // fault, and an owner's issue only explains a refused one.
  const ownFileTables = ownFileRoot === undefined ? [] : accountTables(ownFileRoot);
  const ownerIssues = [...sectionOwnerIssues(raw), ...cacheRetentionIssues(raw)].filter(({ path }) =>
    !ownFileTables.some((table) => isDescendant(path, table)) || schemaIssues.some((issue) => isDescendant(issue.path, path)));
  if (Result.isFailure(result)) {
    // Unknown keys are tolerated at this external boundary: a stale key from a
    // removed feature or a key written by a newer Flywheel must not reject a
    // working config. Prune and warn; only faults on recognized keys are fatal.
    for (const issue of schemaIssues.filter((candidate) => candidate.unknownKey)) {
      pruneRawPath(raw, issue.path);
      warnings.push(unknownKeyWarning(issue.path, guide));
      diagnostics.push({ kind: "document", reason: "unmapped-setting" });
    }
    const fatal = schemaIssues.filter((issue) => !issue.unknownKey && !ownerIssues.some((owned) => isDescendant(issue.path, owned.path)));
    if (fatal.length > 0 || ownerIssues.length > 0) {
      const issues = [...fatal, ...ownerIssues];
      throw new ConfigLoadError(formatValidationIssues(issues, guide), "VALIDATION", mergeDiagnostics(diagnostics, diagnosticsForIssues(issues)));
    }
    result = decode(raw);
    if (Result.isFailure(result)) {
      const issues = collectSchemaIssues(result.failure.issue);
      throw new ConfigLoadError(formatValidationIssues(issues, guide), "VALIDATION", mergeDiagnostics(diagnostics, diagnosticsForIssues(issues)));
    }
  } else if (ownerIssues.length > 0) {
    throw new ConfigLoadError(formatValidationIssues(ownerIssues, guide), "VALIDATION", mergeDiagnostics(diagnostics, diagnosticsForIssues(ownerIssues)));
  }
  warnings.push(...buildCustomProvidersFromConfig(result.success).warnings);
  warnUnknownHeaderReadings(result.success.projects, warnings, diagnostics);
  warnUnknownPromptSections(result.success.disabled_prompt_sections, warnings, diagnostics);
  for (const { path, message } of installedConfigSections().flatMap((section) => section.ownerWarnings?.(raw[section.key]) ?? [])) {
    warnings.push(`WARNING: Config key "${displayPath(path)}": ${message}`);
    diagnostics.push({ kind: "document", reason: "unmapped-setting" });
  }
  return { config: result.success, moduleError };
}

/** Normalizes external module selection while leaving refused bytes untouched on disk.
 *  The persisted disabled_modules and enabled_modules keys own the selection, which the
 *  decoded config holds as `modules`; the file does not recognize a key of that name. */
function normalizeCapabilityModules(raw: UnknownObject, warnings: string[], guide: string): string | undefined {
  const selection = decodeModuleSelection(raw);
  delete raw["disabled_modules"];
  delete raw["enabled_modules"];
  if (Object.hasOwn(raw, "modules")) warnings.push(unknownKeyWarning(["modules"], guide));
  raw.modules = selection.moduleIds;
  if (selection.error !== undefined) warnings.push(`WARNING: ${selection.error}`);
  return selection.error;
}

/** The account-wide `auto_delete_session_days` made every project's sweep
 *  delete; each project now states its own value. It grants nothing while it
 *  waits for `retireAccountAutoDelete` to remove it.
 *  Compatibility: last written by v0.1.5. */
function stripRetiredAccountAutoDelete(raw: UnknownObject): void {
  delete raw["auto_delete_session_days"]; // retired setting
}

/** A malformed external permission cannot authorize a persistent process. The
 * original file remains unchanged, so a later settings write can repair it. */
export function normalizePersistentProcessPermission(raw: UnknownObject, warnings: string[], diagnostics: ConfigDiagnostic[] = []): void {
  if (raw.allow_persistent_processes === undefined || typeof raw.allow_persistent_processes === "boolean") return;
  raw.allow_persistent_processes = false;
  warnings.push('WARNING: Invalid config value "allow_persistent_processes". Persistent processes stay off until flywheel.toml is corrected.');
  diagnostics.push({ kind: "setting", settingId: "allowPersistentProcesses", path: ["allow_persistent_processes"], reason: "normalized-value" });
}

/** A reading that a newer Flywheel or an absent module names stays in the
 *  file, so its place is there when the reading returns. */
function warnUnknownHeaderReadings(projects: FlywheelConfig["projects"], warnings: string[], diagnostics: ConfigDiagnostic[]): void {
  const known = headerReadingIds();
  for (const [projectRoot, { header }] of Object.entries(projects)) {
    const unknown = header.filter((id) => !known.includes(id));
    if (unknown.length === 0) continue;
    warnings.push(`WARNING: Unknown header reading in "${displayPath(["projects", projectRoot, "header"])}": ${unknown.join(", ")}. The header skips it and the file keeps it. Recognized readings: ${known.join(", ")}.`);
    diagnostics.push({ kind: "project-setting", settingId: "header", projectRoot, reason: "unknown-entry" });
  }
}

/** A section that a newer Flywheel names stays in the file, so it is off again when that release runs. */
function warnUnknownPromptSections(disabled: readonly string[], warnings: string[], diagnostics: ConfigDiagnostic[]): void {
  const unknown = disabled.filter((id) => !isPromptSectionSwitch(id));
  if (unknown.length === 0) return;
  warnings.push(`WARNING: Unknown section in "disabled_prompt_sections": ${unknown.join(", ")}. It turns nothing off and flywheel.toml keeps it. Recognized sections: ${PROMPT_SECTION_SWITCHES.map(({ id }) => id).join(", ")}.`);
  diagnostics.push({ kind: "setting", settingId: "disabledPromptSections", path: ["disabled_prompt_sections"], reason: "unknown-entry" });
}

function stripInactiveRoleKeys(raw: UnknownObject, warnings: string[]): void {
  for (const { profileId, roles: profileRoles } of profileRoleTables(raw)) {
    const profileInvalid: string[] = [];
    for (const roleId of Object.keys(profileRoles)) {
      const retention = configRoleRetention(roleId);
      if (retention !== "retained") Reflect.deleteProperty(profileRoles, roleId);
      if (retention === "unknown") profileInvalid.push(roleId);
    }
    if (profileInvalid.length === 0) continue;
    warnings.push(`Pruned unknown role id(s) from [profiles.${profileId}.roles]: ${profileInvalid.join(", ")}. Delete them from flywheel.toml or define matching personas.`);
  }
}

function profileRoleTables(raw: UnknownObject): Array<{ profileId: string; roles: UnknownObject }> {
  if (!isRecord(raw.profiles)) return [];
  const tables: Array<{ profileId: string; roles: UnknownObject }> = [];
  for (const [profileId, profile] of Object.entries(raw.profiles)) {
    if (isRecord(profile) && isRecord(profile.roles)) tables.push({ profileId, roles: profile.roles });
  }
  return tables;
}

/** Remove one authored key so a tolerated unknown key cannot fail the strict re-decode. */
function pruneRawPath(raw: UnknownObject, path: readonly string[]): void {
  const parent = path.slice(0, -1).reduce<unknown>((node, segment) => (isRecord(node) ? node[segment] : undefined), raw);
  const key = path[path.length - 1];
  // oxlint-disable-next-line typescript/no-dynamic-delete -- boundary: raw external TOML object, pruned once before decode; no hot path
  if (isRecord(parent) && key !== undefined) delete parent[key];
}

function unknownKeyWarning(path: readonly string[], guide: string): string {
  const siblings = recognizedSiblings(path.slice(0, -1));
  const recognized = siblings.length > 0 ? ` Recognized keys: ${siblings.join(", ")}.` : "";
  return `WARNING: Unrecognized config key "${displayPath(path)}". The key is ignored.${recognized} Configuration reference: ${guide}`;
}

interface ConfigIssue {
  readonly path: readonly string[];
  readonly actual?: unknown;
  readonly unknownKey?: true;
  /** The section owner's own wording of a shape issue; it replaces the schema's line. */
  readonly message?: string;
}

/** The issues every installed module section explains about its own
 *  authored table, before the document is decoded. A schema issue under one
 *  of these paths is the same mismatch said worse, so the owner's line wins. */
function sectionOwnerIssues(raw: UnknownObject): ConfigIssue[] {
  return installedConfigSections().flatMap((section) => section.ownerIssues?.(raw[section.key]) ?? []);
}

function cacheRetentionIssues(raw: UnknownObject): ConfigIssue[] {
  if (!isRecord(raw.cache_retention)) return [];
  const declared = new Map(installedModules().flatMap((module) => module.contributions.flatMap((contribution) =>
    contribution.domain === "providers" ? [[contribution.id, contribution.value.definition.cacheRetentionPolicies] as const] : [])));
  return Object.entries(raw.cache_retention).flatMap(([provider, value]) => {
    const policies = declared.get(provider);
    if (policies && isOneOf(policies, value)) return [];
    return [{
      path: ["cache_retention", provider],
      actual: value,
      message: policies === undefined
        ? "This provider has no configurable cache-retention policy."
        : `Allowed policies: ${policies.join(", ")}.`,
    }];
  });
}

function collectSchemaIssues(issue: unknown, prefix: readonly string[] = []): ConfigIssue[] {
  if (!isRecord(issue)) return [];
  if (issue._tag === "Pointer" && Array.isArray(issue.path)) {
    const path = issue.path.filter((part): part is string | number => typeof part === "string" || typeof part === "number").map(String);
    return collectSchemaIssues(issue.issue, [...prefix, ...path]);
  }
  if (Array.isArray(issue.issues) && issue.issues.length > 0) return issue.issues.flatMap((child) => collectSchemaIssues(child, prefix));
  if (isRecord(issue.issue)) return collectSchemaIssues(issue.issue, prefix);
  const actual = issue.input;
  if (issue._tag === "UnexpectedKey") return [{ path: prefix, actual, unknownKey: true }];
  return [{ path: prefix, ...(actual === undefined ? {} : { actual }) }];
}

function diagnosticsForIssues(issues: readonly ConfigIssue[]): ConfigDiagnostic[] {
  const diagnostics = new Map<string, ConfigDiagnostic>();
  for (const issue of issues) {
    // An issue can sit inside a setting's value, such as one entry of a list.
    const definition = PERSISTED_SETTING_DEFINITIONS.find((candidate) => candidate.path.every((segment, index) => segment === issue.path[index]));
    const diagnostic: ConfigDiagnostic = definition !== undefined && isPersistedSettingId(definition.id)
      ? { kind: "setting", settingId: definition.id, path: definition.path, reason: "invalid-value" }
      : projectSettingDiagnostic(issue.path) ?? { kind: "document", reason: "unmapped-setting" };
    diagnostics.set(diagnosticKey(diagnostic), diagnostic);
  }
  return [...diagnostics.values()];
}

/** The diagnostic of an issue at or inside `projects.<root>.<key>`, when the key is a project setting. */
function projectSettingDiagnostic(path: readonly string[]): ConfigDiagnostic | undefined {
  const [section, projectRoot, key] = path;
  if (section !== "projects" || projectRoot === undefined || key === undefined) return undefined;
  const settingId = projectSettingRowOfKey(key);
  return settingId === undefined ? undefined : { kind: "project-setting", settingId, projectRoot, reason: "invalid-value" };
}

function diagnosticKey(diagnostic: ConfigDiagnostic): string {
  switch (diagnostic.kind) {
    case "setting": return `${diagnostic.kind}:${diagnostic.settingId}:${diagnostic.reason}`;
    case "project-setting": return `${diagnostic.kind}:${diagnostic.projectRoot}:${diagnostic.settingId}:${diagnostic.reason}`;
    case "document": return `${diagnostic.kind}:${diagnostic.reason}`;
  }
}

export function mergeDiagnostics(...groups: readonly (readonly ConfigDiagnostic[])[]): ConfigDiagnostic[] {
  const merged = new Map<string, ConfigDiagnostic>();
  for (const diagnostic of groups.flat()) merged.set(diagnosticKey(diagnostic), diagnostic);
  return [...merged.values()];
}

function formatValidationIssues(issues: readonly ConfigIssue[], guide: string): string {
  const unique = new Map<string, ConfigIssue>();
  for (const issue of issues) {
    const key = issue.path.join("\u0000");
    if (!unique.has(key)) unique.set(key, issue);
  }
  const lines = [...unique.values()]
    .toSorted((left, right) => comparePaths(displayConfigPath(left.path), displayConfigPath(right.path)))
    .map(formatIssue);
  return `Invalid configuration:\n${lines.join("\n")}\n\nConfiguration reference: ${guide}`;
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isDescendant(path: readonly string[], parent: readonly string[]): boolean {
  return path.length > parent.length && parent.every((segment, index) => path[index] === segment);
}

function formatIssue(issue: ConfigIssue): string {
  const entry = configReferenceEntry(issue.path);
  const path = displayConfigPath(issue.path);
  const found = safeFound(issue.actual, entry);
  if (issue.message !== undefined) return `- ${path}: ${issue.message}`;
  if (issue.unknownKey) {
    const siblings = recognizedSiblings(issue.path.slice(0, -1));
    return `- ${path}: found ${found}; recognized keys: ${siblings.length > 0 ? siblings.join(", ") : "none"}; default: not applicable.`;
  }
  return `- ${path}: found ${found}; expected ${entry?.type ?? "a recognized configuration value"}${allowed(entry)}; default: ${defaultText(entry)}.`;
}

function recognizedSiblings(parent: readonly string[]): string[] {
  const names = new Set<string>();
  for (const entry of configReference().entries) {
    if (entry.schemaSegments.length <= parent.length) continue;
    if (!parent.every((segment, index) => entry.schemaSegments[index] === "*" || entry.schemaSegments[index] === segment)) continue;
    const name = entry.authoredSegments[parent.length];
    if (name !== undefined && name !== "*") names.add(name);
  }
  return [...names].toSorted();
}

function allowed(entry: ConfigReferenceEntry | undefined): string {
  const values = entry?.constraints?.enum;
  if (Array.isArray(values) && values.every((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
    return `; allowed values: ${values.map(String).join(", ")}`;
  }
  const minimum = numericConstraint(entry?.constraints, "minimum");
  const maximum = numericConstraint(entry?.constraints, "maximum");
  if (minimum !== undefined || maximum !== undefined) return `; allowed range: ${minimum ?? "unbounded"} to ${maximum ?? "unbounded"}`;
  return "";
}

function numericConstraint(value: unknown, key: "minimum" | "maximum"): number | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = numericConstraint(child, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value[key] === "number") return value[key];
  for (const child of Object.values(value)) {
    const found = numericConstraint(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function defaultText(entry: ConfigReferenceEntry | undefined): string {
  if (entry?.sensitivity !== "public" || entry.defaultState.kind !== "decoded") return "not applicable";
  const value = entry.defaultState.value;
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? JSON.stringify(value) : "not applicable";
}

function safeFound(value: unknown, entry: ConfigReferenceEntry | undefined): string {
  if (entry?.sensitivity === "public" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null)) {
    return JSON.stringify(value);
  }
  return safeType(value);
}

function safeType(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (isRecord(value)) return "table";
  return value === undefined ? "missing value" : typeof value;
}

/** The account's settings as its file states them now, beside those of `project`, for a command that only reads them.
 *  Unlike the runtime's owner, it converts a retired shape in memory alone, so it never writes a file that another
 *  release serves. Faults of the two files count as in `loadConfig`. */
export function readConfigSnapshot(userDataRoot: string, project?: SettingsProject): LoadResult {
  const file = globalConfigFile(userDataRoot);
  return decodeForProject(withCurrentValues(readConfigFile(file) ?? ""), process.env, userDataRoot, file, project);
}

/** Read current TOML after a locked conversion, or undefined for a missing file. Refused reads and refused account
 *  settings throw; a retired value that cannot be rewritten reads in its current spelling. */
export function readCanonicalConfigFile(filePath: string, userDataRoot: string): string | undefined {
  const absPath = resolve(filePath);
  let content: string | undefined;
  try {
    content = readConfigFile(absPath);
    if (content === undefined || !hasRetiredConfig(content)) return content;
    return withConfigOwnershipBlocking({ configPath: absPath }, (ownership) => {
      const read = convertRetiredConfig(ownership, (candidate) => {
        const decoded = decodeCanonicalConfigText(candidate, {}, userDataRoot, absPath);
        if (decoded.moduleError !== undefined) throw new ConfigLoadError(decoded.moduleError, "VALIDATION");
      }, { configPath: absPath, userDataRoot });
      if (read.kind === "failure") throw new ConfigLoadError(`Cannot read config file: ${absPath}`, "FILE_READ_ERROR");
      return read.kind === "text" ? read.text : "";
    });
  } catch (err) {
    if (err instanceof ConfigLoadError) throw err;
    const unconverted = content === undefined ? undefined : readUnconverted(content, err);
    if (unconverted !== undefined) return unconverted;
    throw new ConfigLoadError(`Cannot read config file: ${absPath} (${errorMessage(err)})`, "FILE_READ_ERROR");
  }
}

/** The table that a config file's text states. Throws a `ConfigLoadError` that names `diagnosticPath` and, when it can
 *  be proven, the line of the fault. */
export function parseConfigText(content: string, guide: string, diagnosticPath?: string): UnknownObject {
  try {
    const parsed = content.length === 0 ? {} : Bun.TOML.parse(content);
    if (!isRecord(parsed)) throw new ConfigLoadError(`Config file is not a table\n\nConfiguration reference: ${guide}`, "PARSE_ERROR", [{ kind: "document", reason: "toml-syntax" }]);
    return parsed;
  } catch (err) {
    if (err instanceof ConfigLoadError) throw err;
    const line = provenTomlErrorLine(content);
    throw new ConfigLoadError(
      `Failed to parse config file${diagnosticPath === undefined ? "" : ` ${diagnosticPath}`}${line === undefined ? "" : ` at line ${line}`}\n\nConfiguration reference: ${guide}`,
      "PARSE_ERROR",
      [{ kind: "document", reason: "toml-syntax", ...(line === undefined ? {} : { line }) }],
    );
  }
}

function provenTomlErrorLine(content: string): number | undefined {
  const lines = content.split("\n");
  let lastValid = 0;
  for (let index = 1; index <= lines.length; index += 1) {
    try {
      Bun.TOML.parse(lines.slice(0, index).join("\n"));
      lastValid = index;
    } catch (error) {
      if (isIncompleteTomlPrefix(error)) continue;
      if (lastValid === index - 1) return index;
    }
  }
  return undefined;
}

function isIncompleteTomlPrefix(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes("unterminated") || message.includes("to close a table header");
}

function isRecord(cause: unknown): cause is UnknownObject {
  return cause !== null && typeof cause === "object" && !Array.isArray(cause);
}

function deepMerge(
  target: UnknownObject,
  source: UnknownObject,
) {
  const result = { ...target };
  for (const [key, val] of Object.entries(source)) {
    const existing = result[key];
    if (isRecord(val) && isRecord(existing)) {
      result[key] = deepMerge(existing, val);
    } else {
      result[key] = val;
    }
  }
  return result;
}
