import { existsSync } from "node:fs";
import { Schema } from "effect";
import { asRecord } from "../../../infra/guards/record.js";
import { projectSettingsFile } from "../../../infra/platform/files/paths.js";
import { projectEntryDir } from "../../../infra/platform/files/project-state-directory.js";
import { recordedProjects } from "../../../infra/projects/project-records.js";
import { removeSemanticSubtree, tomlValueLiteral, upsertSemanticAssignment } from "../../config/config-assignment.js";
import type { ConfigFileLocation } from "../../config/config-file.js";
import { accountPath, settingsPlace } from "../../config/project-settings.js";
import { createRuntimeConfigOwner, type ConfigMutationResult, type RuntimeConfigOwner } from "../../config/runtime-config-owner.js";
import { configSection } from "../../config/schema/config-section.js";
import { ConfigWriteError } from "../../config/writer.js";
import { resolveMcpClient } from "./clients.js";
import { isMcpEnabledOverride, mcpConfigSection, McpServerConfigSchema, ownEntry, type McpConfig, type McpConfiguredServers, type McpScope } from "./config.js";

type SemanticValue = null | string | number | boolean | readonly SemanticValue[] | { readonly [key: string]: SemanticValue | undefined };
type Environment = { readonly [K in string]: string | undefined };

function canonical(value: SemanticValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value).filter((entry): entry is [string, SemanticValue] => entry[1] !== undefined).toSorted(([left], [right]) => compareCodePoints(left, right)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

function compareCodePoints(left: string, right: string): number {
  // SAFETY: String iteration yields nonempty Unicode code-point strings.
  const a = Array.from(left, (character) => character.codePointAt(0)!);
  // SAFETY: String iteration yields nonempty Unicode code-point strings.
  const b = Array.from(right, (character) => character.codePointAt(0)!);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    // SAFETY: The loop bounds index below both array lengths.
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

/** Where a server's entries live: `servers` for a configured server, `connectors` for a claude.ai connector. */
type McpEntryKind = "servers" | "connectors";

/** Opaque selected-state expectation. Includes local choice, global fallback and the person's texts, not unrelated names or settings. */
export function mcpExpectedToken(config: McpConfig, projectRoot: string, name: string, kind: McpEntryKind = "servers"): string {
  const project = ownEntry(config.projects, projectRoot);
  return new Bun.CryptoHasher("sha256").update(canonical({
    ...(kind === "connectors" ? { kind } : { descriptions: { global: ownEntry(config.descriptions, name), project: ownEntry(project?.descriptions, name) } }),
    global: ownEntry(config[kind], name) ?? null,
    project: ownEntry(project?.[kind], name) ?? null,
  })).digest("hex");
}

/** The path of an entry in the global table, which is also its path in a project's own settings file. */
const pathFor = (name: string, kind: McpEntryKind | "descriptions" = "servers"): readonly string[] => ["mcp", kind, name];

/** The project whose settings an edit in `scope` changes, or undefined for the global table. */
const editedProject = ({ scope, projectRoot }: { readonly scope: McpScope; readonly projectRoot: string }): string | undefined => scope === "project" ? projectRoot : undefined;

export interface McpSelectedMutation {
  readonly projectRoot: string;
  readonly server: string;
  readonly scope: McpScope;
  readonly expected: string;
}

/** Set an authored definition or a private enabled override. A claude.ai connector, which claude.ai defines, keeps
 *  only its enabled choice. The fresh selected state is compared under account config ownership. */
export function setMcpEnabled(owner: Pick<RuntimeConfigOwner, "mutateSection">, request: McpSelectedMutation & { readonly enabled: boolean; readonly connector?: boolean }): Promise<ConfigMutationResult> {
  const kind: McpEntryKind = request.connector === true ? "connectors" : "servers";
  return owner.mutateSection(mcpConfigSection, request.expected,
    (config) => mcpExpectedToken(config, request.projectRoot, request.server, kind),
    (source, config, at) => {
      if (request.connector === true) return upsertSemanticAssignment(source, at([...pathFor(request.server, kind), "enabled"]), tomlValueLiteral(request.enabled));
      const project = ownEntry(config.projects, request.projectRoot);
      const local = project ? ownEntry(project.servers, request.server) : undefined;
      const global = ownEntry(config.servers, request.server);
      const selected = request.scope === "global" ? global : local ?? global;
      if (selected === undefined) throw new Error("MCP server no longer exists");
      return upsertSemanticAssignment(source, at([...pathFor(request.server), "enabled"]), tomlValueLiteral(request.enabled));
    }, editedProject(request));
}

/** Set the MCP client of an HTTP server in the scope that defines it. A choice equal to the client that the server
 *  gets without one is not stored, so the built-in list's reason shows and later list changes still apply. An
 *  enabled-only override and a stdio server have no client, so they refuse. */
export function setMcpClient(owner: Pick<RuntimeConfigOwner, "mutateSection">, request: McpSelectedMutation & { readonly client: "flywheel" | "claude" }, env: Environment): Promise<ConfigMutationResult> {
  return owner.mutateSection(mcpConfigSection, request.expected,
    (config) => mcpExpectedToken(config, request.projectRoot, request.server),
    (source, config, at) => {
      const project = ownEntry(config.projects, request.projectRoot);
      const selected = request.scope === "global" ? ownEntry(config.servers, request.server) : project ? ownEntry(project.servers, request.server) : undefined;
      if (selected === undefined || isMcpEnabledOverride(selected)) throw new Error("MCP definition no longer exists in this scope");
      if (selected.url === undefined) throw new Error("A stdio MCP server has no client choice");
      const path = at([...pathFor(request.server), "client"]);
      const { client: _chosen, ...unchosen } = selected;
      return resolveMcpClient(unchosen, env)?.kind === request.client ? removeSemanticSubtree(source, path) : upsertSemanticAssignment(source, path, tomlValueLiteral(request.client));
    }, editedProject(request));
}

/** Set the person's description of a server for all projects, or for one project, which can also describe a global
 *  server. An empty one removes the text of that scope. */
export function setMcpDescription(owner: Pick<RuntimeConfigOwner, "mutateSection">, request: McpSelectedMutation & { readonly description: string }): Promise<ConfigMutationResult> {
  return owner.mutateSection(mcpConfigSection, request.expected,
    (config) => mcpExpectedToken(config, request.projectRoot, request.server),
    (source, config, at) => {
      const local = ownEntry(ownEntry(config.projects, request.projectRoot)?.servers, request.server);
      if (ownEntry(config.servers, request.server) === undefined && (request.scope === "global" || local === undefined)) throw new Error("MCP server no longer exists");
      const path = at(pathFor(request.server, "descriptions"));
      const description = request.description.trim();
      return description === "" ? removeSemanticSubtree(source, path) : upsertSemanticAssignment(source, path, tomlValueLiteral(description));
    }, editedProject(request));
}

/** Turn the account's claude.ai connectors on or off for every project. */
export function setMcpClaudeAiConnectors(owner: Pick<RuntimeConfigOwner, "mutateSection">, enabled: boolean): Promise<ConfigMutationResult> {
  return owner.mutateSection(mcpConfigSection, true, () => true, (source) => upsertSemanticAssignment(source, ["mcp", "claude_ai_connectors"], tomlValueLiteral(enabled)));
}

/** Remove the stated authored entry and its text. Global removal also removes the enabled-only overrides and the texts of
 *  each project that depend on it, in the account's file and in the settings file of each recorded project that has one.
 *  Credentials are untouched.
 *
 *  Each file is one publication, and the global definition goes last: a removal that is cut leaves the server in the
 *  list, where a second removal finishes. The other order would leave an override that turns off a later server of the
 *  same name. A settings file with a fault refuses the global removal before any file changes. */
export async function removeMcpServer(owner: Pick<RuntimeConfigOwner, "mutateSection">, request: McpSelectedMutation, account: AccountLocation): Promise<ConfigMutationResult> {
  const { projectRoot, server, scope } = request;
  const entries = [pathFor(server), pathFor(server, "descriptions")];
  const selectedState = (config: McpConfig): string => mcpExpectedToken(config, projectRoot, server);
  if (scope === "project") return await owner.mutateSection(mcpConfigSection, request.expected, selectedState, (source, config, at) => {
    if (ownEntry(ownEntry(config.projects, projectRoot)?.servers, server) === undefined) throw new Error("MCP definition no longer exists in this scope");
    return entries.map(at).reduce(removeSemanticSubtree, source);
  }, projectRoot);

  // The removal from the project's own file changes the reviewed state, so the last step compares only the global part.
  const globalState = (config: McpConfig): string => selectedState({ ...config, projects: {} });
  let reviewed = "";
  const review = await owner.mutateSection(mcpConfigSection, request.expected, (config) => {
    reviewed = globalState(config);
    return selectedState(config);
  }, () => undefined);
  if (!review.ok) return review;
  const refused = await removeFromOwnSettings(server, entries, account);
  if (refused !== undefined) return refused;
  return await owner.mutateSection(mcpConfigSection, reviewed, globalState, (source, config) => {
    if (ownEntry(config.servers, server) === undefined) throw new Error("MCP definition no longer exists in this scope");
    return [...entries, ...rootsWithoutDefinition(source, server).flatMap((root) => entries.map((entry) => accountPath(root, entry)))].reduce(removeSemanticSubtree, source);
  });
}

/** The account's configuration file and the data root that holds the entries of its projects. */
type AccountLocation = ConfigFileLocation & { readonly userDataRoot: string };

/** The settings file of one project cannot be read or decoded, so nothing can be removed from it. */
class ProjectSettingsFaultError extends ConfigWriteError {
  constructor(readonly file: string) {
    super(`Invalid project settings: ${file}`);
  }
}

/** Removes `entries` from the settings file of each project that has one and holds no definition of `server`. Answers
 *  the result that refused, or undefined. */
async function removeFromOwnSettings(server: string, entries: readonly (readonly string[])[], account: AccountLocation): Promise<ConfigMutationResult | undefined> {
  const projects = recordedProjects(account.userDataRoot).flatMap(({ id, root }) => {
    const settingsDir = projectEntryDir(account.userDataRoot, id);
    const file = projectSettingsFile(settingsDir);
    return existsSync(file) ? [{ projectRoot: root, settingsDir, file }] : [];
  });
  const opened: { readonly projectRoot: string; readonly owner: RuntimeConfigOwner }[] = [];
  try {
    for (const { projectRoot, settingsDir, file } of projects) {
      const owner = await createRuntimeConfigOwner({ ...account, project: { projectRoot, settingsDir }, watch: false });
      opened.push({ projectRoot, owner });
      if (owner.snapshot().projectStatus?.kind === "malformed") return { ok: false, kind: "parse-or-decode-failed", error: new ProjectSettingsFaultError(file) };
    }
    for (const { projectRoot, owner } of opened) {
      const config = configSection(owner.snapshot().config, mcpConfigSection);
      const project = ownEntry(config.projects, projectRoot);
      const entry = ownEntry(project?.servers, server);
      const depends = entry === undefined ? ownEntry(project?.descriptions, server) !== undefined : isMcpEnabledOverride(entry);
      if (!depends) continue;
      const result = await owner.mutateSection(mcpConfigSection, mcpExpectedToken(config, projectRoot, server), (current) => mcpExpectedToken(current, projectRoot, server),
        (source, _config, at) => entries.map(at).reduce(removeSemanticSubtree, source), projectRoot);
      if (!result.ok) return result;
    }
    return undefined;
  } finally {
    await Promise.all(opened.map(({ owner }) => owner.dispose()));
  }
}

/** The projects of the account's file whose choices there hold no definition of `server`, so they depend on the global
 *  one. The decoded config cannot tell, because it shows a project with its own file as that file states it. */
function rootsWithoutDefinition(source: string, server: string): readonly string[] {
  const projects = asRecord(asRecord(asRecord(Bun.TOML.parse(source))?.mcp)?.projects) ?? {};
  return Object.entries(projects).flatMap(([root, choices]) => {
    const entry = asRecord(ownEntry(asRecord(asRecord(choices)?.servers), server));
    return entry === undefined || (entry.command === undefined && entry.url === undefined) ? [root] : [];
  });
}

/** The definitions to add to one scope: the global configuration, or the private choices of `projectRoot`. */
export interface McpServerAddition {
  readonly projectRoot: string;
  readonly scope: McpScope;
  readonly servers: McpConfiguredServers;
}

/** Add every definition of `additions`, refusing all of them when a name exists in its scope. Project definitions can
 *  shadow global names. Those of one file are one publication. The owner's project can have a settings file of its own,
 *  which then takes its additions first, so a fault of that file adds nothing. The additions of any other project go to
 *  that project's tables in the account's file. Another project with a settings file of its own needs an owner of its
 *  own, because this one does not know that file. */
export async function addMcpServers(owner: RuntimeConfigOwner, additions: readonly McpServerAddition[]): Promise<ConfigMutationResult> {
  const entries = additions.flatMap(({ projectRoot, scope, servers }) => Object.entries(servers).map(([name, value]) => ({
    projectRoot, scope, name, value: Schema.decodeUnknownSync(McpServerConfigSchema, { onExcessProperty: "error" })(value),
    place: settingsPlace(owner.project, editedProject({ projectRoot, scope })),
  })));
  type Entry = (typeof entries)[number];
  const add = (added: readonly Entry[], refusedNames: readonly Entry[], projectRoot?: string): Promise<ConfigMutationResult> => owner.mutateSection(mcpConfigSection, refusedNames.map(() => false),
    (config) => refusedNames.map((entry) => {
      const existing = entry.scope === "global" ? config.servers : ownEntry(config.projects, entry.projectRoot)?.servers;
      return existing !== undefined && Object.hasOwn(existing, entry.name);
    }),
    (source) => added.reduce((next, { place, name, value }) => upsertSemanticAssignment(next, place.path(pathFor(name)), tomlValueLiteral(value)), source), projectRoot);
  const own = entries.filter(({ place }) => place.file === "project");
  const shared = entries.filter(({ place }) => place.file === "account");
  if (own.length === 0) return await add(shared, shared);
  const result = await add(own, entries, owner.project?.projectRoot);
  return result.ok && shared.length > 0 ? await add(shared, shared) : result;
}

/** Safe user guidance for saved, refused, and unknown publication outcomes. Raw errors remain inside the config
 *  authority; a refusal for the settings file of a project names that file, which can be of another project. */
export function mcpMutationMessage(result: ConfigMutationResult): string | undefined {
  if (!result.ok) return result.kind === "write-outcome-unknown"
    ? "Saving could not be verified. Check MCP settings before trying again."
    : result.kind === "stale" ? "MCP settings changed. Review the current server and try again."
    : result.error instanceof ProjectSettingsFaultError ? `MCP settings were not changed. Check ${result.error.file} and try again.`
    : "MCP settings were not changed. Check the configuration and try again.";
  if (result.subscriberOutcome.kind === "committed-but-degraded") return result.durabilityWarning === undefined
    ? "MCP settings were saved, but connections could not fully update. Check their status."
    : "MCP settings were saved, but connections could not fully update and publication verification or durability could not be confirmed. Check their status.";
  if (result.durabilityWarning !== undefined) return "MCP settings were saved, but publication verification or durability could not be confirmed.";
  return undefined;
}
