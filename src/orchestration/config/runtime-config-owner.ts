import { deepFreeze } from "../../infra/guards/deep-freeze.js";
import { errorMessage } from "../../infra/diagnostics/error-message.js";
import { Log } from "../../infra/diagnostics/log.js";
import { createOrderedLane } from "../../infra/async/ordered-lane.js";
import type { FlywheelConfig } from "./schema/schema.js";
import { CONFIG_DEFAULTS } from "./schema/schema.js";
import { projectSettingsFile } from "../../infra/platform/files/paths.js";
import { redactSecrets } from "../../infra/redact-secrets.js";
import { configFilePath, ConfigPublicationError, heldConfigIdentity, publishedConfigIdentity, readConfigAt, watchConfigFile, withConfigOwnership, type ConfigFileLocation, type ConfigReadResult, type ConfigWatchOptions } from "./config-file.js";
import { composeConfig, ConfigLoadError, decodeConfigReads, mergeDiagnostics, readProjectSettings, type ConfigDiagnostic, type ConfigReads, type DecodedConfigReads } from "./loader.js";
import { settingsPlace, type SettingsFile, type SettingsPlace, type SettingsProject } from "./project-settings.js";
import { type ModuleConfigSection, configSection, installedModuleConfigSettings } from "./schema/config-section.js";
import type { Schema } from "effect";
import { installedProviderSettings } from "../module-contract/module-catalog.js";
import { PERSISTED_SETTING_DEFINITIONS, profileBooleanSettingDefinition, projectSettingDefinition, settingDefinitions, type ApplicationMode, type PersistedSettingDefinition, type ProfileBooleanSettingId, type ProjectSettingId, type SettingApplication, type SettingDefinition, type SettingDefinitionId } from "./schema/setting-definitions.js";
import { ConfigWriteError, patchDefinedSetting, patchProfileBoolean, patchProfileProviderSetting } from "./writer.js";
import { tomlValueLiteral, upsertSemanticAssignment } from "./config-assignment.js";
import type { RuntimeConfigValues } from "../../protocol/settings/runtime-config-protocol-types.js";
import { convertRetiredConfig, hasRetiredConfig, readUnconverted, withoutAccountAutoDelete } from "./conversion/retired-config-tables.js";

export const CONFIG_VALUE_ABSENT = Symbol("config-value-absent");
const log = Log.create({ service: "runtime-config" });
interface ConfigTree { readonly [key: string]: ConfigTreeValue }
type ConfigTreeValue = null | string | number | boolean | readonly ConfigTreeValue[] | ConfigTree;
type ConfigExpectedValue = ConfigTreeValue | typeof CONFIG_VALUE_ABSENT;
type RuntimeConfigStatus =
  | { readonly kind: "valid" }
  | { readonly kind: "missing" }
  /** `message` names each fault for the person and holds no private value. No log record carries it. */
  | { readonly kind: "malformed"; readonly fallback: "defaults" | "last-valid"; readonly message: string }
  | { readonly kind: "disposed" };

export interface RuntimeConfigSnapshot {
  readonly revision: number;
  readonly config: Readonly<FlywheelConfig>;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly sourceIdentity: string;
  /** The status of the account's file. */
  readonly status: RuntimeConfigStatus;
  /** The status of the project's own settings file, absent while the account's file holds the project's settings. A
   *  fault here leaves the account's settings in force, and a fault there leaves the project's. */
  readonly projectStatus?: RuntimeConfigStatus;
}

type ConfigSubscriberOutcome =
  | { readonly kind: "settled" }
  | { readonly kind: "committed-but-degraded"; readonly errors: readonly string[] };
export type ConfigMutationResult =
  | { readonly ok: true; readonly snapshot: RuntimeConfigSnapshot; readonly subscriberOutcome: ConfigSubscriberOutcome; readonly durabilityWarning?: string }
  | { readonly ok: false; readonly kind: "stale" | "disposed" | "lock-failed" | "parse-or-decode-failed" | "write-not-applied" | "write-outcome-unknown"; readonly error: ConfigWriteError };

type Subscriber = (snapshot: RuntimeConfigSnapshot) => void | Promise<void>;
type UseTimeDecoder<T> = (read: ConfigReadResult) => T;
type UseTimeDecision<T, R> = (value: T) => R;
/** The config as it is when `source` is the text of the edited file. Throws for a text that does not decode. */
type DecodeSource = (source: string) => FlywheelConfig;
interface ChangedDefinition { readonly id: string; readonly applications: readonly SettingApplication[] }
interface ConfigPublication { readonly snapshot: RuntimeConfigSnapshot; readonly settlement: Promise<ConfigSubscriberOutcome> }
interface SubscriberWaiter { readonly resolve: () => void; readonly reject: (error: unknown) => void }
interface SubscriberInvocation { readonly snapshot: RuntimeConfigSnapshot; readonly waiters: SubscriberWaiter[] }
interface SubscriberLane { active: Promise<void> | undefined; pending: SubscriberInvocation | undefined }
type StagedMutation =
  | { readonly result: ConfigMutationResult }
  | { readonly publication: RuntimeConfigSnapshot; readonly durabilityWarning: string | undefined; readonly settlement: Promise<ConfigSubscriberOutcome> };

export interface RuntimeConfigOwnerOptions extends ConfigFileLocation {
  /** The project whose own settings the config holds. Without one, the config holds what the account's file states. */
  readonly project?: SettingsProject;
  readonly watch?: boolean;
  readonly watchOptions?: ConfigWatchOptions;
  readonly env?: { readonly [key: string]: string | undefined };
  readonly watchFile?: typeof watchConfigFile;
  readonly withOwnership?: typeof withConfigOwnership;
}

export interface RuntimeConfigOwner {
  readonly project?: SettingsProject;
  snapshot(): RuntimeConfigSnapshot;
  refresh(): Promise<RuntimeConfigSnapshot>;
  /** Runs `subscriber` after a publication that changed the named setting, or
   *  the module config section a module owns, and waits for it when the
   *  setting applies live or replaces a resource. Removing the last registration
   *  cancels queued invocations and waits for the active callback. */
  subscribe(setting: SettingDefinitionId | ModuleConfigSection, subscriber: Subscriber): () => Promise<void>;
  /** Observe every publication, with the same removal contract as `subscribe`. */
  subscribeAll(subscriber: Subscriber): () => Promise<void>;
  mutate(settingId: string, expected: ConfigExpectedValue, value: string | number | boolean | readonly (string | number)[]): Promise<ConfigMutationResult>;
  /** Reset common Settings and the selected profile's provider and module settings in one
   *  validated commit. A changed reset target refuses the entire write.
   *  Disabled module sections and host-owned runtime policies remain untouched. */
  resetSettings(profileId: string): Promise<ConfigMutationResult>;
  /** Writes one declared, UI-safe module setting. Supply the profile ID only for a profile control. */
  mutateModuleSetting(section: ModuleConfigSection, key: string, expected: boolean | readonly number[], value: boolean | readonly number[], defaultValue: boolean | readonly number[], profileId?: string): Promise<ConfigMutationResult>;
  /** Compare selected JSON-compatible semantics from a freshly decoded section under ownership.
   * Patch synchronously using that same section and source. Validate before publication and await section subscribers.
   * Stale or invalid edits publish nothing; publication and subscriber outcomes retain their normal mutation meanings.
   * A patch that returns undefined publishes nothing either, and the result is ok when the expectation holds.
   * With `projectRoot`, the edit is of that project's settings: the source is the file that holds them, and `at` turns
   * a path in a project's own file into the path in that source. Without it, the source is the account's file. */
  mutateSection<S extends Schema.Top & Schema.Decoder<unknown, never>>(section: ModuleConfigSection<S>, expected: ConfigExpectedValue, select: (value: S["Type"]) => ConfigExpectedValue, patch: (source: string, value: S["Type"], at: SettingsPlace["path"]) => string | undefined, projectRoot?: string): Promise<ConfigMutationResult>;
  mutateProfileBoolean(settingId: ProfileBooleanSettingId, profileId: string, expected: boolean, value: boolean): Promise<ConfigMutationResult>;
  /** Edits the provider tables in one validated commit. `edit` runs under ownership with the fresh source and its
   *  decoded [custom_providers] and [local_providers] tables, so a decision that depends on the current entries,
   *  such as a free id, is made against the bytes that the write replaces. It returns the next text, or undefined to
   *  write and publish nothing; then the result is ok with the current snapshot. */
  mutateProviderTables(edit: (source: string, tables: Pick<FlywheelConfig, "custom_providers" | "local_providers">) => string | undefined): Promise<ConfigMutationResult>;
  /** Writes one setting of the project at the canonical root `projectRoot`
   *  (ARCH-RUNTIME-086), in the file that holds its settings. An unauthored value is compared as the setting's
   *  default, and no other project's value is read or written. */
  mutateProjectSetting<Id extends ProjectSettingId>(settingId: Id, projectRoot: string, expected: RuntimeConfigValues[Id], value: RuntimeConfigValues[Id]): Promise<ConfigMutationResult>;
  /** Removes the retired account-wide automatic deletion of unused chats in
   *  one validated commit, so every project is off until the person turns it
   *  on there (PI-INTERACTION-065). Resolves with the days the removed value
   *  turned on, 0 for a value that turned nothing on, or undefined when the
   *  file states none. Of concurrent callers, only the first removes it. A
   *  refused commit, such as for a file that does not decode, keeps every
   *  byte and rejects with its `ConfigWriteError`. */
  retireAccountAutoDelete(): Promise<number | undefined>;
  /** Writes one provider-scoped numeric setting. `defaultValue` is what an
   *  unauthored key is compared as, so a caller's expectation states the
   *  value in force rather than the file's silence. */
  mutateProfileProviderSetting(profileId: string, providerId: string, key: string, expected: number, value: number, defaultValue: number): Promise<ConfigMutationResult>;
  /** Re-read one safety field and make its decision in the config ownership
   *  window. `decode` receives the read outcome, so a refused or unreadable
   *  file is a decision input rather than an exception. */
  revalidateUseTime<T, R>(decode: UseTimeDecoder<T>, decide: UseTimeDecision<T, R>): Promise<R>;
  /** An observer of one safety field for decisions that change nothing, such
   *  as capability admission. Each call is one observation, and it is the
   *  decision's linearization point.
   *
   *  A call reads the file in the config ownership window, as
   *  `revalidateUseTime` does, unless the published file is still the file
   *  that this observer's last ownership read observed. Then it returns the
   *  value that read decoded and takes no ownership. Taking ownership writes a
   *  lock record and removes it, each synced to disk on the calling thread, so
   *  an unchanged file costs one `lstat` instead. A missing file is always read
   *  under ownership, because on Windows a replacement in progress also reads
   *  as missing, and so is a file whose last read was refused. The observer keeps only the decoded value, never the file
   *  text, which can hold credentials. */
  useTimeObserver<T>(decode: UseTimeDecoder<T>): () => Promise<T>;
  dispose(): Promise<void>;
}

/** Initialize from committed config bytes before exposing a snapshot or arming the watcher. */
export async function createRuntimeConfigOwner(options: RuntimeConfigOwnerOptions): Promise<RuntimeConfigOwner> {
  let disposed = false;
  const publicationLane = createOrderedLane();
  const subscribers = new Map<string, Set<Subscriber>>();
  const snapshotSubscribers = new Set<Subscriber>();
  const subscriberLanes = new Map<Subscriber, SubscriberLane>();
  const ownedInvocations = new Set<Promise<void>>();
  let current = await publicationLane.run(async () => snapshotFromReads(options, await readCurrentFiles(options), undefined));

  const invokeSubscriber = (subscriber: Subscriber, lane: SubscriberLane, invocation: SubscriberInvocation): void => {
    const active = Promise.resolve().then(() => subscriber(invocation.snapshot)).then(
      () => { for (const waiter of invocation.waiters) waiter.resolve(); },
      (error) => { for (const waiter of invocation.waiters) waiter.reject(error); },
    ).then(() => {
      lane.active = undefined;
      const pending = lane.pending;
      lane.pending = undefined;
      if (pending !== undefined) invokeSubscriber(subscriber, lane, pending);
    });
    lane.active = active;
    ownedInvocations.add(active);
    void active.finally(() => { ownedInvocations.delete(active); });
  };

  const scheduleSubscriber = (subscriber: Subscriber, snapshot: RuntimeConfigSnapshot): Promise<void> => {
    const waiter = Promise.withResolvers<void>();
    const lane = subscriberLanes.get(subscriber) ?? { active: undefined, pending: undefined };
    subscriberLanes.set(subscriber, lane);
    if (lane.active === undefined) invokeSubscriber(subscriber, lane, { snapshot, waiters: [waiter] });
    else if (lane.pending === undefined) lane.pending = { snapshot, waiters: [waiter] };
    else {
      lane.pending.waiters.push(waiter);
      lane.pending = { snapshot, waiters: lane.pending.waiters };
    }
    return waiter.promise;
  };

  const unsubscribe = async (subscriber: Subscriber): Promise<void> => {
    const lane = subscriberLanes.get(subscriber);
    const pending = lane?.pending;
    if (lane && pending) {
      lane.pending = undefined;
      for (const waiter of pending.waiters) waiter.reject(new Error("Runtime config subscriber was removed before settlement"));
    }
    await lane?.active;
    if (subscriberLanes.get(subscriber) === lane && lane?.active === undefined && lane?.pending === undefined
      && !snapshotSubscribers.has(subscriber) && ![...subscribers.values()].some((entries) => entries.has(subscriber))) {
      subscriberLanes.delete(subscriber);
    }
  };

  const notifySnapshotSubscribers = (snapshot: RuntimeConfigSnapshot): void => {
    for (const subscriber of snapshotSubscribers) {
      void scheduleSubscriber(subscriber, snapshot).catch(() => {
        log.error("runtime-config-subscriber-failed", { code: "runtime-config-subscriber-failed" });
      });
    }
  };

  const notify = (snapshot: RuntimeConfigSnapshot, changes: readonly ChangedDefinition[]): Promise<ConfigSubscriberOutcome> => {
    const invocations = new Map<Subscriber, boolean>();
    for (const { id, applications } of changes) {
      for (const subscriber of subscribers.get(id) ?? []) {
        invocations.set(subscriber, invocations.get(subscriber) === true || applications.some(({ mode }) => waitsForSubscriber(mode)));
      }
    }
    const waiting: Promise<void>[] = [];
    for (const [subscriber, wait] of invocations) {
      const result = scheduleSubscriber(subscriber, snapshot);
      if (wait) waiting.push(result);
      else void result.catch(() => { log.error("runtime-config-subscriber-failed", { code: "runtime-config-subscriber-failed" }); });
    }
    return Promise.allSettled(waiting).then((results) => {
      const failed = results.filter((result) => result.status === "rejected").length;
      if (failed === 0) return { kind: "settled" };
      log.error("runtime-config-subscriber-failed", { code: "runtime-config-subscriber-failed", count: failed });
      return { kind: "committed-but-degraded", errors: Array.from({ length: failed }, () => "subscriber-failed") };
    });
  };

  const publishFromDisk = async (): Promise<ConfigPublication> => {
    if (disposed) return { snapshot: current, settlement: Promise.resolve({ kind: "settled" }) };
    const next = snapshotFromReads(options, await readCurrentFiles(options), current);
    if (samePublication(current, next)) return { snapshot: current, settlement: Promise.resolve({ kind: "settled" }) };
    const previous = current;
    current = next;
    notifySnapshotSubscribers(next);
    return { snapshot: next, settlement: notify(next, changedDefinitions(previous.config, next.config)) };
  };

  const refresh = async (): Promise<RuntimeConfigSnapshot> => {
    const publication = await publicationLane.run(async () => publishFromDisk());
    await publication.settlement;
    return publication.snapshot;
  };

  const ownFile: ConfigFileLocation | undefined = options.project?.settingsDir === undefined ? undefined : { configPath: projectSettingsFile(options.project.settingsDir) };
  const watcher = options.watch === false ? undefined : (options.watchFile ?? watchConfigFile)(options, () => { void refresh(); }, ownFile === undefined ? options.watchOptions : { ...options.watchOptions, companion: ownFile });

  const mutateConfig = async (
    expected: ConfigExpectedValue,
    actualValue: (source: string, decode: DecodeSource) => ConfigExpectedValue,
    patch: (source: string, decode: DecodeSource) => string | undefined,
    file: SettingsFile = "account",
  ): Promise<ConfigMutationResult> => {
    const staged = await publicationLane.run<StagedMutation>(async () => {
      if (disposed) return { result: failure("disposed", "Runtime config owner is disposed") };
      let publication: RuntimeConfigSnapshot | undefined;
      let durabilityWarning: string | undefined;
      let mutationFailure: Extract<ConfigMutationResult, { readonly ok: false }> | undefined;
      let unchanged = false;
      try {
        // The other file is only read, so its lock is never held together with this one.
        const account = file === "account" ? undefined : await readCurrentConfig(options);
        await (options.withOwnership ?? withConfigOwnership)(file === "account" ? options : ownFile ?? options, (ownership) => {
          let nextText: string | undefined;
          let reads: ConfigReads;
          let decoded: DecodedConfigReads;
          try {
            const read = account === undefined ? convertRetiredConfig(ownership, (text) => { validateAccountText(text, options); }, options) : ownership.read();
            if (read.kind === "failure") throw new ConfigWriteError("Config file was refused or unreadable");
            const source = read.kind === "text" ? read.text : "";
            const project = account === undefined ? readProjectSettings(options.project) : undefined;
            const readsWith = (text: string): ConfigReads => account === undefined ? { account: { kind: "text", text }, project } : { account, project: { kind: "text", text } };
            const decode: DecodeSource = (text) => composeConfig(decodeEdited(readsWith(text), file, options), options.project?.projectRoot, current.config);
            if (!expectedMatches(actualValue(source, decode), expected)) {
              mutationFailure = failure("stale", "Expected configuration values are stale");
              return;
            }
            nextText = patch(source, decode);
            if (nextText === undefined) {
              unchanged = true;
              return;
            }
            reads = readsWith(nextText);
            decoded = decodeEdited(reads, file, options);
            if (file === "account") requireModuleSelection(decoded.account);
          } catch (error) {
            mutationFailure = failure("parse-or-decode-failed", errorMessage(error));
            return;
          }
          try {
            const durability = ownership.write(nextText);
            durabilityWarning = durability === undefined ? undefined : errorMessage(durability);
            if (durabilityWarning !== undefined) log.error("runtime-config-directory-sync-failed", { code: "runtime-config-directory-sync-failed", reason: "publication-verification-or-durability" });
          } catch (error) {
            mutationFailure = failure(error instanceof ConfigPublicationError && error.outcome === "unknown" ? "write-outcome-unknown" : "write-not-applied", errorMessage(error));
            return;
          }
          const saved = snapshotFromReads(options, reads, current, decoded);
          publication = durabilityWarning === undefined ? saved : freezeSnapshot({ ...saved, warnings: [...saved.warnings, "Config saved but publication verification or durability could not be confirmed."] });
        });
      } catch (error) {
        return { result: failure("lock-failed", errorMessage(error)) };
      }
      if (mutationFailure !== undefined) return { result: mutationFailure };
      if (unchanged) return { result: { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } } };
      if (publication === undefined) return { result: failure("lock-failed", "Config ownership completed without running the mutation") };
      const previous = current;
      current = publication;
      notifySnapshotSubscribers(publication);
      return { publication, durabilityWarning, settlement: notify(publication, changedDefinitions(previous.config, publication.config)) };
    });
    if ("result" in staged) return staged.result;
    const subscriberOutcome = await staged.settlement;
    return staged.durabilityWarning === undefined
      ? { ok: true, snapshot: staged.publication, subscriberOutcome }
      : { ok: true, snapshot: staged.publication, subscriberOutcome, durabilityWarning: staged.durabilityWarning };
  };

  return {
    ...(options.project === undefined ? {} : { project: options.project }),
    snapshot: () => current,

    refresh,
    subscribe: (setting, subscriber) => {
      const settingId = typeof setting === "string" ? setting : setting.key;
      definitionForSubscription(settingId);
      const entries = subscribers.get(settingId) ?? new Set<Subscriber>();
      entries.add(subscriber);
      subscribers.set(settingId, entries);
      return async () => {
        entries.delete(subscriber);
        if (![...subscribers.values()].some((subscribersForSetting) => subscribersForSetting.has(subscriber)) && !snapshotSubscribers.has(subscriber)) await unsubscribe(subscriber);
      };
    },
    subscribeAll: (subscriber) => {
      snapshotSubscribers.add(subscriber);
      return async () => {
        snapshotSubscribers.delete(subscriber);
        if (![...subscribers.values()].some((subscribersForSetting) => subscribersForSetting.has(subscriber))) await unsubscribe(subscriber);
      };
    },
    resetSettings: async (profileId) => {
      const definitions = PERSISTED_SETTING_DEFINITIONS.flatMap((definition) => definition.reset === undefined ? [] : [{ ...definition, reset: definition.reset }]);
      const moduleSettings = installedModuleConfigSettings().filter(({ moduleId }) => current.config.modules.includes(moduleId)).map(({ setting }) => ({
        path: moduleSettingPath(setting.section, setting.key, setting.control === "config-number-list" && setting.scope === "profile" ? profileId : undefined),
        defaultValue: setting.defaultValue,
      }));
      const providerSettings = installedProviderSettings();
      const expectation = (config: Readonly<FlywheelConfig>): string => JSON.stringify({
        modules: config.modules,
        settings: definitions.map((definition) => valueAt(config, definition.path)),
        moduleSettings: moduleSettings.map(({ path, defaultValue }) => moduleSettingValue(config, path, defaultValue)),
        providerSettings: providerSettings.map((setting) => config.profiles[profileId]?.providers[setting.providerId]?.[setting.key] ?? setting.defaultValue),
      });
      return mutateConfig(
        expectation(current.config),
        (source, decode) => expectation(decode(source)),
        (source, decode) => {
          const config = decode(source);
          let next = source;
          for (const definition of definitions) next = patchDefinedSetting(next, definition, typeof definition.reset === "function" ? definition.reset(config) : definition.reset);
          for (const setting of moduleSettings) next = patchDefinedSetting(next, setting, setting.defaultValue);
          for (const setting of providerSettings) next = patchProfileProviderSetting(next, profileId, setting.providerId, setting.key, setting.defaultValue);
          return next;
        },
      );
    },
    mutate: async (settingId, expected, value) => {
      let definition: PersistedSettingDefinition;
      try {
        definition = definitionFor(settingId);
      } catch (error) {
        return failure("parse-or-decode-failed", errorMessage(error));
      }
      return mutateConfig(
        expected,
        (source, decode) => expected === CONFIG_VALUE_ABSENT
          ? valueAt(parseTable(source), definition.path)
          : valueAt(decode(source), decodedPath(definition.path)),
        (source) => patchDefinedSetting(source, definition, value),
      );
    },
    mutateModuleSetting: async (section, key, expected, value, defaultValue, profileId) => {
      const path = moduleSettingPath(section.key, key, profileId);
      return mutateConfig(
        expected,
        (source, decode) => moduleSettingValue(decode(source), path, defaultValue),
        (source) => patchDefinedSetting(source, { path }, value),
      );
    },
    mutateSection: async (section, expected, select, patch, projectRoot) => {
      let selected: ReturnType<typeof configSection<typeof section.schema>>;
      const place = settingsPlace(options.project, projectRoot);
      return mutateConfig(
        expected,
        (source, decode) => {
          selected = configSection(decode(source), section);
          return select(selected);
        },
        (source) => patch(source, selected, place.path),
        place.file,
      );
    },
    mutateProfileBoolean: async (settingId, profileId, expected, value) => {
      const definition = profileBooleanSettingDefinition(settingId);
      return mutateConfig(
        expected,
        (source) => {
          const authored = valueAt(parseTable(source), ["profiles", profileId, definition.key]);
          return authored === CONFIG_VALUE_ABSENT ? definition.defaultValue : authored;
        },
        (source) => patchProfileBoolean(source, profileId, definition, value),
      );
    },
    mutateProviderTables: async (edit) => mutateConfig(
      null,
      () => null,
      (source, decode) => {
        const config = decode(source);
        return edit(source, { custom_providers: config.custom_providers, local_providers: config.local_providers });
      },
    ),
    mutateProjectSetting: async (settingId, projectRoot, expected, value) => {
      const definition = projectSettingDefinition(settingId);
      const place = settingsPlace(options.project, projectRoot);
      const path = place.path([definition.key]);
      return mutateConfig(
        expected,
        (source) => {
          const authored = valueAt(parseTable(source), path);
          return authored === CONFIG_VALUE_ABSENT ? definition.defaultValue : authored;
        },
        (source) => upsertSemanticAssignment(source, path, tomlValueLiteral(value)),
        place.file,
      );
    },
    retireAccountAutoDelete: async () => {
      // The unlocked read keeps the common case, a file without the key, free
      // of the lock; the commit decides again under it.
      const read = readConfigAt(options);
      if (read.kind !== "text" || withoutAccountAutoDelete(read.text) === undefined) return undefined;
      let days: number | undefined;
      const result = await mutateConfig(null, () => null, (source) => {
        const retired = withoutAccountAutoDelete(source);
        days = retired?.days;
        return retired?.text;
      });
      if (!result.ok) throw result.error;
      return days;
    },
    mutateProfileProviderSetting: async (profileId, providerId, key, expected, value, defaultValue) => mutateConfig(
      expected,
      (source) => {
        const authored = valueAt(parseTable(source), ["profiles", profileId, "providers", providerId, key]);
        return authored === CONFIG_VALUE_ABSENT ? defaultValue : authored;
      },
      (source) => patchProfileProviderSetting(source, profileId, providerId, key, value),
    ),
    revalidateUseTime: async (decode, decide) => await publicationLane.run(async () => (options.withOwnership ?? withConfigOwnership)(options, (ownership) => decide(decode(convertRetiredConfig(ownership, (text) => { validateAccountText(text, options); }, options))))),
    useTimeObserver: (decode) => {
      // The value the last ownership read decoded, and the identity of the
      // published file it read. The identity is taken before the read, so a
      // file that changes during the read is kept under its old identity and
      // is read again at the next observation. The identity an observation
      // compares is the one the config watch holds: a change by another
      // process is seen after its watch event, and at the latest at the
      // watch's next revalidation, one second later. Without a confirmed
      // watch, and on Windows, each observation examines the file. A write
      // in this process is seen by the next observation. A refused read is never kept:
      // a refusal can be transient (a sharing violation, EMFILE), and keeping
      // it would hold the decision on stale state until the file changes.
      let owned: { readonly identity: string; readonly value: ReturnType<typeof decode> } | undefined;
      return async () => {
        const identity = heldConfigIdentity(options);
        if (identity !== "" && identity === owned?.identity) return owned.value;
        return await publicationLane.run(async () => (options.withOwnership ?? withConfigOwnership)(options, (ownership) => {
          const held = publishedConfigIdentity(options);
          const read = convertRetiredConfig(ownership, (text) => { validateAccountText(text, options); }, options);
          const value = decode(read);
          owned = held === "" || read.kind === "failure" ? undefined : { identity: held, value };
          return value;
        }));
      };
    },
    dispose: async () => {
      await publicationLane.run(async () => {
        if (disposed) return;
        disposed = true;
        watcher?.dispose();
        current = freezeSnapshot({ ...current, revision: current.revision + 1, status: { kind: "disposed" } });
        notifySnapshotSubscribers(current);
      });
      while (ownedInvocations.size > 0) await Promise.allSettled(ownedInvocations);
      subscribers.clear();
      snapshotSubscribers.clear();
      subscriberLanes.clear();
    },
  };
}

async function readCurrentFiles(options: RuntimeConfigOwnerOptions): Promise<ConfigReads> {
  return { account: await readCurrentConfig(options), project: readProjectSettings(options.project) };
}

/** The account's file as it is now, converted first when it holds a retired shape. */
async function readCurrentConfig(options: RuntimeConfigOwnerOptions): Promise<ConfigReadResult> {
  const read = readConfigAt(options);
  if (read.kind !== "text" || !hasRetiredConfig(read.text)) return read;
  try {
    return await (options.withOwnership ?? withConfigOwnership)(options, (ownership) => convertRetiredConfig(ownership, (text) => { validateAccountText(text, options); }, options));
  } catch (error) {
    const text = readUnconverted(read.text, error);
    return text === undefined ? { kind: "failure", code: "refused-or-unreadable" } : { kind: "text", text };
  }
}

function snapshotFromReads(options: RuntimeConfigOwnerOptions, reads: ConfigReads, previous: RuntimeConfigSnapshot | undefined, decoded = decodeReads(reads, options)): RuntimeConfigSnapshot {
  const fallback = previous?.config ?? CONFIG_DEFAULTS;
  const composed = composeConfig(decoded, options.project?.projectRoot, fallback);
  const { account, project } = decoded;
  const accountFault = account instanceof ConfigLoadError ? account : undefined;
  const projectFault = project instanceof ConfigLoadError ? project : undefined;
  for (const fault of [accountFault, projectFault]) {
    if (fault !== undefined) log.warn("runtime-config-read-malformed", { code: "runtime-config-read-malformed", file: fault === accountFault ? "account" : "project" });
  }
  return freezeSnapshot({
    revision: previous === undefined ? 0 : previous.revision + 1,
    config: account instanceof ConfigLoadError || account.moduleError === undefined ? composed
      : { ...composed, modules: fallback.modules, require_workflow_confirmation: fallback.require_workflow_confirmation },
    warnings: account instanceof ConfigLoadError ? previous?.warnings ?? [] : account.warnings.map((warning) => redactSecrets(warning)),
    diagnostics: mergeDiagnostics(account instanceof ConfigLoadError ? faultDiagnostics(account) : account.diagnostics, projectFault === undefined ? [] : faultDiagnostics(projectFault)),
    sourceIdentity: reads.project === undefined ? readIdentity(reads.account) : `${readIdentity(reads.account)}+${readIdentity(reads.project)}`,
    status: fileStatus(reads.account, accountFault, previous?.status),
    ...(reads.project === undefined ? {} : { projectStatus: fileStatus(reads.project, projectFault, previous?.projectStatus) }),
  });
}

function faultDiagnostics({ diagnostics }: ConfigLoadError): readonly ConfigDiagnostic[] {
  return diagnostics.length > 0 ? diagnostics : [{ kind: "document", reason: "unmapped-setting" }];
}

/** The person reads the message, and a key pasted into the wrong setting stands in it as the value that was refused. */
function fileStatus(read: ConfigReadResult, fault: ConfigLoadError | undefined, previous: RuntimeConfigStatus | undefined): RuntimeConfigStatus {
  if (fault !== undefined) return { kind: "malformed", fallback: malformedFallback(previous), message: redactSecrets(fault.message) };
  return read.kind === "missing" ? { kind: "missing" } : { kind: "valid" };
}

function malformedFallback(previous: RuntimeConfigStatus | undefined): "defaults" | "last-valid" {
  return previous?.kind === "valid" || (previous?.kind === "malformed" && previous.fallback === "last-valid") ? "last-valid" : "defaults";
}

function readIdentity(read: ConfigReadResult): string {
  switch (read.kind) {
    case "missing": return "missing";
    case "failure": return `failure:${read.code}`;
    case "text": return sourceIdentity(read.text);
  }
}

function decodeReads(reads: ConfigReads, options: RuntimeConfigOwnerOptions): DecodedConfigReads {
  return decodeConfigReads(reads, options.project, options.env ?? process.env, options.userDataRoot, configFilePath(options));
}

/** Decodes both files and throws for a fault of the edited one. A fault of the other file does not refuse the edit. */
function decodeEdited(reads: ConfigReads, edited: SettingsFile, options: RuntimeConfigOwnerOptions): DecodedConfigReads {
  const decoded = decodeReads(reads, options);
  if (decoded[edited] instanceof ConfigLoadError) throw decoded[edited];
  return decoded;
}

/** Throws for a text of the account's file that does not decode, whatever the project's own file states. */
function validateAccountText(text: string, options: RuntimeConfigOwnerOptions): void {
  const ownFileIsEmpty: Pick<ConfigReads, "project"> = options.project?.settingsDir === undefined ? {} : { project: { kind: "missing" } };
  requireModuleSelection(decodeEdited({ account: { kind: "text", text }, ...ownFileIsEmpty }, "account", options).account);
}

function requireModuleSelection(account: DecodedConfigReads["account"]): void {
  if (!(account instanceof ConfigLoadError) && account.moduleError !== undefined) throw new ConfigLoadError(account.moduleError, "VALIDATION", account.diagnostics);
}

function parseTable(text: string): ConfigTree {
  const parsed: unknown = text.length === 0 ? {} : Bun.TOML.parse(text);
  const value = configTreeValue(parsed);
  if (!isConfigTree(value)) throw new ConfigWriteError("Config file is not a table");
  return value;
}

function definitionFor(id: string): PersistedSettingDefinition {
  const definition = PERSISTED_SETTING_DEFINITIONS.find((candidate) => candidate.id === id);
  if (definition === undefined) throw new ConfigWriteError(`Unknown persisted setting: ${id}`);
  return definition;
}

function definitionForSubscription(id: string): SettingDefinition {
  const definition = settingDefinitions().find((candidate) => candidate.id === id);
  if (definition === undefined) throw new ConfigWriteError(`Unknown config setting: ${id}`);
  return definition;
}

function moduleSettingPath(section: string, key: string, profileId: string | undefined): readonly string[] {
  return profileId === undefined ? [section, key] : [section, "profiles", profileId, key];
}

function moduleSettingValue(config: Readonly<FlywheelConfig>, path: readonly string[], defaultValue: boolean | readonly number[]): ConfigExpectedValue {
  const value = valueAt(config, path);
  return value === CONFIG_VALUE_ABSENT ? defaultValue : value;
}

function valueAt(root: unknown, path: readonly string[]): ConfigExpectedValue {
  let current = configTreeValue(root);
  for (const segment of path) {
    if (!isConfigTree(current) || !(segment in current)) return CONFIG_VALUE_ABSENT;
    const child = current[segment];
    if (child === undefined) return CONFIG_VALUE_ABSENT;
    current = child;
  }
  return current;
}

function configTreeValue(value: unknown): ConfigTreeValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(configTreeValue);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => [key, configTreeValue(child)]));
  throw new ConfigWriteError("Config value has an unsupported type");
}

function isConfigTree(value: ConfigTreeValue): value is ConfigTree {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expectedMatches(actual: ConfigExpectedValue, expected: ConfigExpectedValue): boolean {
  if (actual === CONFIG_VALUE_ABSENT || expected === CONFIG_VALUE_ABSENT) return actual === expected;
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function changedDefinitions(previous: Readonly<FlywheelConfig>, next: Readonly<FlywheelConfig>): ChangedDefinition[] {
  return settingDefinitions().flatMap((definition) => {
    const rootPath = definition.kind === "retained-section" ? [definition.key] : decodedPath(definition.path);
    const applications = definition.applications.filter(({ path }) => JSON.stringify(valueAt(previous, [...rootPath, ...path])) !== JSON.stringify(valueAt(next, [...rootPath, ...path])));
    return applications.length === 0 ? [] : [{ id: definition.id, applications }];
  });
}

function decodedPath(path: readonly string[]): readonly string[] {
  return path[0] === "disabled_modules" || path[0] === "enabled_modules" ? ["modules"] : path;
}

function waitsForSubscriber(mode: ApplicationMode): boolean {
  return mode === "live" || mode === "replace-resource";
}

function sourceIdentity(text: string): string {
  return `${text.length}:${Bun.hash(text).toString(16)}`;
}

function samePublication(left: RuntimeConfigSnapshot, right: RuntimeConfigSnapshot): boolean {
  return left.sourceIdentity === right.sourceIdentity && JSON.stringify([left.status, left.projectStatus]) === JSON.stringify([right.status, right.projectStatus]) && JSON.stringify(left.warnings) === JSON.stringify(right.warnings) && JSON.stringify(left.diagnostics) === JSON.stringify(right.diagnostics);
}


function freezeSnapshot(snapshot: RuntimeConfigSnapshot): RuntimeConfigSnapshot {
  return Object.freeze({ ...snapshot, config: deepFreeze(structuredClone(snapshot.config)), warnings: Object.freeze([...snapshot.warnings]), diagnostics: Object.freeze(snapshot.diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic, ...(diagnostic.kind === "setting" ? { path: Object.freeze([...diagnostic.path]) } : {}) }))), status: Object.freeze({ ...snapshot.status }), ...(snapshot.projectStatus === undefined ? {} : { projectStatus: Object.freeze({ ...snapshot.projectStatus }) }) });
}

function failure(kind: Extract<ConfigMutationResult, { readonly ok: false }>["kind"], message: string): Extract<ConfigMutationResult, { readonly ok: false }> {
  return { ok: false, kind, error: new ConfigWriteError(message) };
}
