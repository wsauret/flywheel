import { Schema } from "effect"
import { existsSync } from "node:fs"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { authDir } from "../../../../../infra/platform/files/paths.js"
import { streamLines } from "../../../../../infra/process/channels/line-channel.js"
import type { LauncherContext } from "../../../../../infra/process-supervisor.js"
import { normalizeAuthProfile } from "../../../../../infra/providers/auth/auth-profile-normalization.js"
import { createKeyResolver, createOwnedCredentialCommandRunner } from "../../../../../infra/providers/auth/resolve-key.js"
import { authStatusCursor, type AuthOperationNotice, type RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import { runtimeDispatchResultSchema } from "../../../../../protocol/rpc/runtime-dispatch-result-schemas.js"
import { runtimeQueryResultSchema } from "../../../../../protocol/rpc/runtime-protocol-schemas.js"
import type { FrontendMutation, RuntimeQuery } from "../../../../../protocol/runtime/app-service-types.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../protocol/runtime-liveness.js"
import { heldAuthStoreLoad } from "../../../../app-service/auth/held-auth-store-load.js"
import { createAuthStatusProjection } from "../../../../app-service/auth/auth-status-projection.js"
import { resolveHeadlessAuthProfile } from "../../../../app-service/auth/headless/headless-profile-runtime.js"
import { composeAuthLogin } from "../../../../app-service/auth/login/auth-login-composition.js"
import { authProfileEligibilityInputRevision, createEligibilityPreparation } from "../../../../app-service/auth/models/eligibility-preparation.js"
import { createLoginSettlement } from "../../../../app-service/auth/models/login-settlement.js"
import { providerModelPreferencePersistence } from "../../../../app-service/auth/models/provider-model-preference-persistence.js"
import { createProviderModelPreferenceService } from "../../../../app-service/auth/models/provider-model-preference-service.js"
import { createRuntimeUiPatchSequencer } from "../../../../app-service/projections/runtime-ui-patch-sequencer.js"
import { AuthProfileManager } from "../../../../auth/auth-profile-manager.js"
import { resolveOwnedAuthProfile } from "../../../../auth/auth-profile-scope.js"
import { publishCustomProvidersFromConfig } from "../../../../config/custom-providers.js"
import { accessProviderRegistry } from "../../../../config/models/access-provider-registry.js"
import { getSharedModelsClient } from "../../../../config/models/llm-clients.js"
import { startModulePolicy } from "../../../../config/policy/module-policy.js"
import { createRuntimeConfigOwner } from "../../../../config/runtime-config-owner.js"
import { adoptConfigSettings } from "./settings-adoption.js"
import type { CliCommandContext } from "../../../../module-contract/cli-contribution.js"
import { composeRealmModuleSnapshot, installedAccessProviderDefinitions, installedCredentialProviderIds, installedCredentialSlotClassifier } from "../../../../module-contract/module-composition.js"
import { decodeRequest, encodeMessage, type MachineAccountMessage, type MachineAccountRequest } from "./machine-account.js"

const log = Log.create({ service: "machine-account" })

export type MachineAccountContext = Pick<CliCommandContext, "directories"> & { readonly launcher: Pick<LauncherContext, "scope"> }

/** Serves this machine's account to the computer that sets it up, one JSON
 *  object on each line of `input` and `write`, until `input` ends. Then it
 *  cancels a login that still runs, waits for the requests in progress, and
 *  releases every service. Requests run side by side, because a login waits
 *  while its answer or its cancellation arrives. Rejects when a line is no
 *  request, because the sender would wait for its answer without end. */
export async function serveMachineAccount(context: MachineAccountContext, input: ReadableStream<Uint8Array>, write: (line: string) => void): Promise<void> {
  let connected = true
  const send = (message: MachineAccountMessage): void => { if (connected) write(encodeMessage(message)) }
  await using account = await openAccount(context, send)
  const running = new Set<Promise<void>>()
  send({ kind: "ready", protocol: "flywheel-machine-account", version: RUNTIME_PROTOCOL_VERSION, home: context.directories.accountHome })
  const nextLine = streamLines(input)
  try {
    for (let line = await nextLine(); line !== undefined; line = await nextLine()) {
      const request = decodeRequest(line)
      if (request === undefined) throw new Error("The computer that sets up this machine sent a request that this release cannot read.")
      const answered = account.answer(request).then(
        (result) => { send({ kind: "result", id: request.id, result }) },
        (cause: unknown) => { send({ kind: "error", id: request.id, message: errorMessage(cause) }) },
      ).finally(() => { running.delete(answered) })
      running.add(answered)
    }
  } finally {
    connected = false
    await account.stop()
    await Promise.all(running)
  }
}

/** The account's auth services with no project and no session: the login,
 *  eligibility, and model setting owners that a project's auth runtime
 *  composes, over the same account files. */
async function openAccount({ directories, launcher: { scope: launcher } }: MachineAccountContext, send: (message: MachineAccountMessage) => void) {
  await using acquired = new AsyncDisposableStack()
  const { userDataRoot } = directories
  const config = acquired.adopt(await createRuntimeConfigOwner({ userDataRoot, watch: false }), (owner) => owner.dispose())
  publishCustomProvidersFromConfig(config.snapshot().config)
  const { policy } = acquired.adopt(await startModulePolicy({ userDataRoot }, config), (started) => started.dispose())
  const moduleSelection = () => composeRealmModuleSnapshot(policy.state())
  // Setup writes the account's own default, so a selector in the SSH user's environment does not apply.
  const profiles = new AuthProfileManager({ userDataRoot, projectRoot: directories.projectRoot, env: {}, config: () => config.snapshot().config })
  const initialProfile = await resolveHeadlessAuthProfile(profiles)
  const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(launcher))
  const owned = (profileId: string) => resolveOwnedAuthProfile(profileId, profiles.inspect(), userDataRoot)
  const resolveLoginProfile = (directory: string) => profiles.inspect().availableProfiles.map(({ id }) => owned(id)).find((profile) => profile?.directory === directory)
  const allowTrainingRoutes = (profileId: string) => config.snapshot().config.profiles[profileId]?.allow_training_routes ?? false

  const providerModels = acquired.adopt(createProviderModelPreferenceService({
    displayName: (providerId) => accessProviderRegistry(moduleSelection()).selection.displayName(providerId),
    allowTrainingRoutes,
    ...providerModelPreferencePersistence((profileId) => authDir(userDataRoot, profileId)),
    recheckAccount: ({ profileId, account, expected }) => { prepareEligibility.recheckAccount({ id: profileId, directory: authDir(userDataRoot, profileId) }, account, expected) },
  }), (service) => service.dispose())
  const prepareEligibility = acquired.adopt(createEligibilityPreparation({
    userDataRoot, resolveKey, launcher, moduleSelection, allowTrainingRoutes,
    prepare: providerModels.prepare,
    publish: providerModels.publish,
    current: providerModels.state,
    inputRevision: authProfileEligibilityInputRevision,
    observeAuth: ({ directory }) => heldAuthStoreLoad(directory),
    normalizeProfile: ({ directory }) => normalizeAuthProfile(directory, installedCredentialSlotClassifier(), installedCredentialProviderIds(), installedAccessProviderDefinitions()),
    refreshMetadata: (signal) => getSharedModelsClient(userDataRoot).refresh(signal),
  }), (preparation) => preparation.dispose())
  const projection = createAuthStatusProjection({
    initialProfile, moduleSelection, resolveLoginProfile,
    eligibilityState: (profileId) => providerModels.state(profileId),
    // Only a project's usage service reads paid-use settings, and a profile send shows none.
    subscriptionSpendConsent: (profileId) => ({ kind: "unavailable", profileId, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE }),
  })
  const patches = createRuntimeUiPatchSequencer()
  const view = (notice?: AuthOperationNotice): RuntimeAuthView => projection.view(profiles.inspect(), notice)
  const publish = async (notice: AuthOperationNotice): Promise<void> => {
    send({ kind: "event", event: { type: "patch", patch: patches.publish({ cursor: authStatusCursor(), payload: { kind: "auth.changed", auth: view(notice) } }) } })
  }
  const login = composeAuthLogin({
    auth: {
      activeProfile: () => profiles.inspect(),
      resolveOwnedProfile: owned,
      resolveLoginProfile,
      authStatusProjection: projection,
      publishLoginNotice: publish,
      publishProfileNotice: (_profileId, notice) => publish(notice),
      // The view is read again for each answer and notice, and no session here holds an earlier one.
      refresh: async () => {},
      // Setup only adds accounts, so no login here renews one.
      settleCatalog: createLoginSettlement({ resolveLoginProfile, prepareEligibility, moduleSelection, renewAccount: () => {}, refreshUsage: async () => {}, admitCredentials: async () => {} }),
    },
    resolveKey, launcher, admit: policy.admit, log,
  })

  const select = async (id: string): Promise<{ readonly id: string }> => {
    await login.cancel("Authentication stopped because the auth profile changed.")
    await profiles.select(id)
    return { id }
  }
  const query = async (request: RuntimeQuery) => {
    switch (request.type) {
      case "authStatusSnapshot": return { auth: view(), snapshotPosition: patches.snapshotPosition({ kind: "cursor", cursor: authStatusCursor() }) }
      case "provider_models.query":
        await prepareEligibility({ id: request.profileId, directory: authDir(userDataRoot, request.profileId) })
        return await providerModels.query(request.profileId, request.target)
      default: throw new Error(`Setup of a machine does not serve the query ${request.type}.`)
    }
  }
  const dispatch = async (mutation: FrontendMutation) => {
    switch (mutation.type) {
      case "auth.profile.create": return await select(await profiles.create(mutation.displayName))
      case "auth.profile.select": return await select(mutation.id)
      case "auth.login": return await login.login(mutation)
      case "auth.login.answer": return await login.answerPrompt(mutation.providerId, mutation.operationId, mutation.answer)
      case "auth.login.complete": return login.completeBrowserLogin(mutation.operationId, mutation.input) ? { ok: true } : { ok: false, error: "This browser login is no longer active." }
      case "auth.login.cancel":
        await login.cancel(undefined, mutation)
        return { ok: true }
      case "provider_models.set_auto_enable": return await providerModels.setAutoEnableNewModels(mutation)
      case "provider_model.set": return await providerModels.set(mutation)
      case "provider_free_routes.set": return await providerModels.setFreeRoutes(mutation)
      default: throw new Error(`Setup of a machine does not serve the change ${mutation.type}.`)
    }
  }
  /** A profile exists before its settings do, because the settings of an id reserve it. */
  const adoptProfile = async ({ profile: { retired, ...profile } }: Extract<MachineAccountRequest, { readonly kind: "profile" }>): Promise<string> => {
    const id = await profiles.adopt(profile, retired)
    // A retired profile that was here takes its own settings with it.
    await config.refresh()
    log.info("auth profile adopted from the computer that sets up this machine", { sameId: id === profile.id, retired: retired.length })
    return id
  }
  const adoptSettings = async ({ toml, profile }: Extract<MachineAccountRequest, { readonly kind: "settings" }>): Promise<number> => {
    const taken = await adoptConfigSettings(toml, { userDataRoot, ...(profile === undefined ? {} : { profile }) })
    publishCustomProvidersFromConfig((await config.refresh()).config)
    await policy.refresh()
    log.info("settings adopted from the computer that sets up this machine", { taken })
    return taken
  }

  const resources = acquired.move()
  return {
    async answer(request: MachineAccountRequest) {
      switch (request.kind) {
        case "query": return Schema.encodeUnknownSync(runtimeQueryResultSchema(request.query.type))(await query(request.query))
        case "dispatch": return Schema.encodeUnknownSync(runtimeDispatchResultSchema(request.mutation.type))(await dispatch(request.mutation))
        case "profile": return await adoptProfile(request)
        case "settings": return await adoptSettings(request)
        case "exists": return request.paths.map((path) => existsSync(path))
      }
    },
    /** Cancels the login that runs and ends discovery, so every request in progress settles. A key that no catalog
     *  confirmed yet is removed again as its login fails. */
    async stop(): Promise<void> {
      login.dispose()
      await prepareEligibility.dispose()
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}
