import { resolve } from "node:path";
import { AuthProfileStore, findLogicalAuthProfile, type AuthProfileAccess, type AuthProfileDescriptor, type AuthProfileInspection, type AuthProfileOperation, type AuthProfilePreRemove } from "../../infra/providers/auth/store/auth-profile-store.js";
import { AUTH_STORE_FILE } from "../../infra/providers/auth/store/auth-store-types.js";
import type { AuthProfileRetirements } from "../../infra/providers/auth/store/auth-profile-retirements.js";
import { authProfileId } from "../../infra/platform/auth-profile-id.js";
import { authDir, globalConfigFile, requireAuthProfileDisplayName, requireAuthProfileId } from "../../infra/platform/files/paths.js";
import { readConfigFile } from "../config/config-file.js";
import { loadConfig, readCanonicalConfigFile } from "../config/loader.js";
import { profileModuleSectionKeys } from "../config/schema/config-section.js";
import { isRecord } from "../../infra/guards/record.js";
import { CONFIG_DEFAULTS, type FlywheelConfig } from "../config/schema/schema.js";
import { migrateRootProviderSettings, removeAuthProjectProfile, retireAuthProfileConfig, setAuthProjectProfile, type ConfigWriteResult } from "../config/writer.js";

const DEFAULT_PROFILE = "default";
const AUTH_PROFILE_ENV = "FLYWHEEL_AUTH_PROFILE";
const MAX_AUTH_STORE_BYTES = 16 * 1024 * 1024;

type AuthProfileSource = "environment" | "project" | "sticky" | "default";

export interface AuthProfileResolution {
  readonly id: string;
  readonly persistedId: string;
  readonly displayName: string;
  readonly source: AuthProfileSource;
  readonly directory: string;
  readonly availableProfiles: readonly AuthProfileDescriptor[];
  readonly projectBinding: string | undefined;
  readonly retirements: AuthProfileRetirements;
}

export type AuthProfileDeletionPreview =
  | { readonly kind: "fresh-default"; readonly source: AuthProfileDescriptor }
  | { readonly kind: "automatic"; readonly source: AuthProfileDescriptor; readonly successor: AuthProfileDescriptor }
  | { readonly kind: "choose"; readonly source: AuthProfileDescriptor; readonly candidates: readonly AuthProfileDescriptor[] };

export type AuthProfileDeletionResult = ConfigWriteResult & {
  readonly successorId: string;
  readonly createdDefault: boolean;
};

export interface AuthProfileManagerOptions {
  readonly userDataRoot: string;
  readonly projectRoot: string;
  readonly configPath?: string;
  readonly env?: { readonly [key: string]: string | undefined };
  readonly store?: AuthProfileStore;
  readonly config?: () => Pick<FlywheelConfig, "auth">;
}

/** A create or rename would make display-name selection ambiguous. */
class AuthProfileDisplayNameConflictError extends Error {
  readonly _tag = "AuthProfileDisplayNameConflictError" as const;
  readonly displayName: string;

  constructor(displayName: string) {
    super(`auth profile display name already exists: ${displayName}`);
    this.displayName = displayName;
  }
}

/** Owns stable profile-id selection and mutable display names. */
export class AuthProfileManager {
  readonly #userDataRoot: string;
  readonly #projectRoot: string;
  readonly #configPath: string | undefined;
  readonly #environmentSelector: string | undefined;
  readonly #store: AuthProfileStore;
  readonly #configSnapshot: (() => Pick<FlywheelConfig, "auth">) | undefined;

  constructor(options: AuthProfileManagerOptions) {
    this.#userDataRoot = options.userDataRoot;
    this.#projectRoot = resolve(options.projectRoot);
    this.#configPath = options.configPath;
    this.#environmentSelector = (options.env ?? process.env)[AUTH_PROFILE_ENV];
    this.#store = options.store ?? new AuthProfileStore(options.userDataRoot);
    this.#configSnapshot = options.config;
  }

  async resolve(): Promise<AuthProfileResolution> {
    return this.#store.withOperation((operation) => this.#resolve({
      profiles: operation.list(),
      stickyProfile: operation.readStickyProfile(),
      retirements: operation.retirements(),
    }));
  }

  /** Resolve the effective profile without changing the auth store. */
  inspect(): AuthProfileResolution {
    return this.#resolve(this.#store.inspect());
  }

  /** Move the retired account-global provider settings under every auth profile while holding the canonical profile operation lock. */
  async migrateProviderSettings(): Promise<ConfigWriteResult> {
    return this.#store.withOperation((operation) => {
      const stored = operation.list().map(({ id }) => id);
      const profiles = stored.includes(DEFAULT_PROFILE) || operation.retirements()[DEFAULT_PROFILE] !== undefined ? stored : [DEFAULT_PROFILE, ...stored];
      return migrateRootProviderSettings(profiles, this.#configLocation());
    });
  }

  /** Admit the effective immutable profile directory. A missing implicit default
   * can be created for first login. `createSelected` creates a missing
   * environment-selected profile, empty, when the selection names exactly that
   * id: a headless run whose auth snapshot carries the profile's credentials. */
  async acquireAccess(options: { readonly createDefault?: boolean; readonly createSelected?: string } = {}): Promise<AuthProfileAccess> {
    return this.#store.withOperation((operation) => {
      const resolution = this.#resolve({
        profiles: operation.list(),
        stickyProfile: operation.readStickyProfile(),
        retirements: operation.retirements(),
      });
      const access = operation.open(resolution.id);
      if (access !== undefined) return access;
      const sticky = operation.readStickyProfile();
      // The implicit Default exists only in name until its first use. An
      // environment selector that names it asks for it as plainly as having
      // no selection at all does.
      const namesImplicitDefault = resolution.source === "environment" || (resolution.projectBinding === undefined && (sticky === undefined || sticky === DEFAULT_PROFILE));
      if (options.createDefault === true && resolution.id === DEFAULT_PROFILE && namesImplicitDefault) {
        return operation.create(DEFAULT_PROFILE);
      }
      if (options.createSelected !== undefined && resolution.source === "environment" && resolution.id === options.createSelected) {
        return operation.create(options.createSelected);
      }
      throw new Error(`auth profile does not exist: ${resolution.id}`);
    });
  }

  async create(displayName: string): Promise<string> {
    requireAuthProfileDisplayName(displayName);
    return this.#store.withOperation((operation) => {
      const profiles = operation.list();
      assertUniqueDisplayName(profiles, displayName);
      const id = availableProfileId(this.#reservedIds(operation), displayName);
      operation.create(id, displayName).close();
      return id;
    });
  }

  /** Makes the profile that another computer names by `id` resolve in this account, so that a chat copied from there keeps
   *  its profile, and answers its id here. The profile with that id is the one, and it takes the sent display name while it
   *  holds no saved account and the name is free. Else the profile that shows the name takes the id as a retired one, and
   *  with neither, this creates the profile. Each id in `retired`, which the other computer moved to that profile, resolves
   *  to it too, unless a profile here with a saved account has that id. */
  async adopt({ id: reference, displayName }: AuthProfileDescriptor, retired: readonly string[]): Promise<string> {
    const sent = requireAuthProfileId(reference);
    requireAuthProfileDisplayName(displayName);
    const adopted = await this.#store.withOperation((operation) => {
      const profiles = operation.list();
      const id = operation.retirements()[sent] ?? sent;
      const named = profiles.find((profile) => profile.displayName.toLowerCase() === displayName.toLowerCase());
      if (profiles.some((profile) => profile.id === id)) {
        if (named === undefined && holdsNoAccount(operation, id)) operation.rename(id, displayName);
        return id;
      }
      if (named === undefined) operation.create(sent, displayName).close();
      else operation.retire(sent, named.id);
      return named?.id ?? sent;
    });
    for (const id of retired.map(requireAuthProfileId)) {
      const replaced = await this.#store.withOperation((operation) => {
        if (id === adopted || operation.retirements()[id] !== undefined) return false;
        if (operation.list().some((profile) => profile.id === id)) return holdsNoAccount(operation, id);
        operation.retire(id, adopted);
        return false;
      });
      if (replaced) await this.delete(id, undefined, adopted);
    }
    return adopted;
  }

  async select(reference: string): Promise<void> {
    const id = requireAuthProfileId(reference);
    if (this.#environmentSelector !== undefined) throw new Error("cannot switch the environment-selected auth profile");
    await this.#store.withOperation((operation) => {
      if (!operation.list().some((profile) => profile.id === id)) throw new Error(`auth profile does not exist: ${id}`);
      operation.writeStickyProfile(id);
    });
  }

  async bind(reference: string): Promise<ConfigWriteResult> {
    const id = requireAuthProfileId(reference);
    return this.#store.withOperation((operation) => {
      if (!operation.list().some((profile) => profile.id === id)) throw new Error(`auth profile does not exist: ${id}`);
      return setAuthProjectProfile(this.#projectRoot, id, this.#projectBinding(), this.#configLocation());
    });
  }

  async unbind(): Promise<ConfigWriteResult> {
    return this.#store.withOperation(() => removeAuthProjectProfile(this.#projectRoot, this.#projectBinding(), this.#configLocation()));
  }

  async rename(reference: string, displayName: string): Promise<void> {
    const id = requireAuthProfileId(reference);
    requireAuthProfileDisplayName(displayName);
    await this.#store.withOperation((operation) => {
      const profiles = operation.list();
      if (!profiles.some((profile) => profile.id === id)) throw new Error(`auth profile does not exist: ${id}`);
      if (this.#environmentSelector !== undefined && resolveEnvironmentProfile(this.#environmentSelector, profiles, operation.retirements()).id === id) throw new Error("cannot rename the environment-selected auth profile");
      assertUniqueDisplayName(profiles, displayName, id);
      operation.rename(id, displayName);
    });
  }

  /** Describe the current stored survivors. Confirmation must pass its exact successor to delete. */
  async previewDelete(id: string): Promise<AuthProfileDeletionPreview> {
    return this.#store.withOperation((operation) => this.#deletionPreview(id, operation));
  }

  /** Confirm an exact successor id, or null for a fresh Default only when no survivor exists.
   * Publish a durable transfer, then clean config, sticky selection and the source tree.
   * Repeating a retired id resumes cleanup using its recorded successor, never a new selection. */
  async delete(reference: string, preRemove: AuthProfilePreRemove | undefined, successor: string | null): Promise<AuthProfileDeletionResult> {
    const id = requireAuthProfileId(reference);
    const successorId = successor === null ? null : requireAuthProfileId(successor);
    return this.#store.withOperation(async (operation) => {
      let destination = operation.retirements()[id];
      let createdDefault = false;
      if (destination === undefined) {
        const preview = this.#deletionPreview(id, operation);
        if (successorId !== null) {
          if (!operation.list().some((profile) => profile.id === successorId && profile.id !== id)) throw new Error(`auth profile transfer destination does not exist: ${successorId}`);
          destination = successorId;
        } else if (preview.kind !== "fresh-default") {
          throw new Error("auth profile deletion preview changed; choose a destination from a fresh preview");
        } else {
          destination = availableProfileId([...this.#reservedIds(operation), id], "Default");
          createdDefault = true;
        }
        try {
          if (createdDefault) operation.create(destination, "Default").close();
          operation.retire(id, destination);
        } catch (error) {
          // Publication can succeed before directory sync fails. Never erase that successor.
          if (createdDefault && operation.retirements()[id] === undefined) await operation.discardUnpublished(destination);
          throw error;
        }
      } else if (successorId !== null && (operation.retirements()[successorId] ?? successorId) !== destination) {
        throw new Error("auth profile transfer already committed to another destination");
      }
      const sticky = operation.readStickyProfile();
      const result = retireAuthProfileConfig(id, destination, this.#configLocation());
      const transfer = { successorId: destination, createdDefault };
      if (!result.ok) return { ...result, ...transfer };
      if (result.durabilityError !== undefined) return { ok: false, error: result.durabilityError, ...transfer };
      if (sticky === id || (createdDefault && sticky === undefined)) operation.writeStickyProfile(destination);
      await operation.delete(id, preRemove);
      return { ...result, ...transfer };
    });
  }

  #deletionPreview(reference: string, operation: AuthProfileOperation): AuthProfileDeletionPreview {
    const id = requireAuthProfileId(reference);
    const profiles = operation.list();
    const source = findLogicalAuthProfile(profiles, operation.retirements(), id);
    if (source === undefined) throw new Error(`auth profile does not exist: ${id}`);
    const candidatesForEnvironment = profiles.some((profile) => profile.id === source.id) ? profiles : [source, ...profiles];
    if (this.#environmentSelector !== undefined && resolveEnvironmentProfile(this.#environmentSelector, candidatesForEnvironment, operation.retirements()).id === id) throw new Error("cannot delete the environment-selected auth profile; unset FLYWHEEL_AUTH_PROFILE and try again");
    const candidates = profiles.filter((profile) => profile.id !== id);
    const successor = candidates[0];
    return successor === undefined ? { kind: "fresh-default", source }
      : candidates.length === 1 ? { kind: "automatic", source, successor }
        : { kind: "choose", source, candidates };
  }

  #reservedIds(operation: AuthProfileOperation): readonly string[] {
    // Retire account-wide choices against the catalog before adding the new profile.
    const config = readCanonicalConfigFile(this.#configPath ?? globalConfigFile(this.#userDataRoot), this.#userDataRoot);
    const parsed = config === undefined ? undefined : Bun.TOML.parse(config);
    const sections = isRecord(parsed) ? [parsed, ...Array.from(profileModuleSectionKeys(), (key) => parsed[key])] : [];
    const configuredIds = sections.flatMap((section) => isRecord(section) && isRecord(section.profiles) ? Object.keys(section.profiles).map(authProfileId) : []);
    return [...operation.list().map((profile) => profile.id), ...Object.keys(operation.retirements()), ...configuredIds];
  }

  #resolve(inspection: AuthProfileInspection): AuthProfileResolution {
    const storedProfiles = inspection.profiles;
    const canonical = (id: string): string => inspection.retirements[id] ?? id;
    const resolutionProfiles = storedProfiles.some((profile) => profile.id === DEFAULT_PROFILE) || inspection.retirements[DEFAULT_PROFILE] !== undefined
      ? storedProfiles
      : [{ id: DEFAULT_PROFILE, displayName: "Default" }, ...storedProfiles];
    const binding = this.#projectBinding();
    const projectBinding = binding === undefined ? undefined : canonical(binding);
    const sticky = inspection.stickyProfile === undefined ? undefined : canonical(inspection.stickyProfile);
    const persistedId = projectBinding ?? sticky ?? canonical(DEFAULT_PROFILE);
    const selected = this.#environmentSelector !== undefined
      ? { ...resolveEnvironmentProfile(this.#environmentSelector, resolutionProfiles, inspection.retirements), source: "environment" as const }
      : projectBinding !== undefined
        ? { id: projectBinding, displayName: displayNameOf(resolutionProfiles, projectBinding), source: "project" as const }
        : sticky !== undefined
          ? { id: sticky, displayName: displayNameOf(resolutionProfiles, sticky), source: "sticky" as const }
          : { id: canonical(DEFAULT_PROFILE), displayName: displayNameOf(resolutionProfiles, canonical(DEFAULT_PROFILE)), source: "default" as const };
    const availableProfiles = storedProfiles.some((profile) => profile.id === DEFAULT_PROFILE) || selected.id === DEFAULT_PROFILE || storedProfiles.length === 0
      ? resolutionProfiles
      : storedProfiles;
    return Object.freeze({
      ...selected,
      persistedId,
      directory: authDir(this.#userDataRoot, selected.id),
      availableProfiles: Object.freeze([...availableProfiles]),
      projectBinding,
      retirements: inspection.retirements,
    });
  }

  /** The project's binding as the config this manager reads states it, before retirement maps it to a successor. A
   *  binding write expects it, so a write from a stale view of the file is refused. */
  #projectBinding(): string | undefined {
    return this.#config().auth.project_profiles[this.#projectRoot];
  }

  #config(): Pick<FlywheelConfig, "auth"> {
    if (this.#configSnapshot !== undefined) return this.#configSnapshot();
    const path = this.#configPath ?? globalConfigFile(this.#userDataRoot);
    return readConfigFile(path) === undefined ? CONFIG_DEFAULTS : loadConfig(path, {}, this.#userDataRoot).config;
  }

  #configLocation() {
    return { userDataRoot: this.#userDataRoot, configPath: this.#configPath };
  }
}

/** The profile that a person's `selector` names: the one with exactly that id, else the one that shows that name in any
 *  case, else the one whose id the selector spells. The shown name comes before another spelling of an id, because a
 *  profile keeps its id when the person gives its name to another profile. */
export function selectedAuthProfile(profiles: readonly AuthProfileDescriptor[], selector: string): AuthProfileDescriptor | undefined {
  const id = authProfileId(selector);
  const named = profiles.filter((profile) => profile.displayName.toLowerCase() === selector.toLowerCase());
  return profiles.find((profile) => profile.id === selector) ?? (named.length === 1 ? named[0] : undefined) ?? profiles.find((profile) => profile.id === id);
}

function resolveEnvironmentProfile(selector: string, profiles: readonly AuthProfileDescriptor[], retirements: AuthProfileRetirements): AuthProfileDescriptor {
  const id = authProfileId(selector);
  return selectedAuthProfile(profiles, retirements[selector] ?? selector) ?? profiles.find((profile) => profile.id === retirements[id]) ?? { id, displayName: selector };
}

/** Whether the stored profile `id` holds no saved account. A file that cannot be read can hold one. */
function holdsNoAccount(operation: AuthProfileOperation, id: string): boolean {
  const access = operation.open(id);
  if (access === undefined) return true;
  try {
    const bytes = access.readFile(AUTH_STORE_FILE, MAX_AUTH_STORE_BYTES);
    const store: unknown = bytes === undefined ? {} : JSON.parse(bytes.toString("utf8"));
    return isRecord(store) && Object.values(store).every((accounts) => Array.isArray(accounts) && accounts.length === 0);
  } catch {
    return false;
  } finally {
    access.close();
  }
}

function displayNameOf(profiles: readonly AuthProfileDescriptor[], id: string): string {
  return profiles.find((profile) => profile.id === id)?.displayName ?? (id === DEFAULT_PROFILE ? "Default" : id);
}

function assertUniqueDisplayName(profiles: readonly AuthProfileDescriptor[], displayName: string, exceptId?: string): void {
  const normalized = displayName.toLowerCase();
  if (profiles.some((profile) => profile.id !== exceptId && profile.displayName.toLowerCase() === normalized)) throw new AuthProfileDisplayNameConflictError(displayName);
}

function availableProfileId(reservedIds: readonly string[], displayName: string): string {
  const slug = displayName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const ids = new Set(reservedIds);
  if (slug !== "" && !ids.has(slug)) return requireAuthProfileId(slug);
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${slug}-${suffix}`;
    if (!ids.has(candidate)) return requireAuthProfileId(candidate);
  }
}
