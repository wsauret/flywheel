import type { RuntimeOwnership } from "../../runtime/runtime-ownership.js"
import type { RuntimeShutdownOwner, RuntimeShutdownOwners } from "../../runtime/runtime-shutdown.js"

/** Assigns the project's acquired resources to their shutdown phases.
 * Throws when a required resource is absent or an acquisition has no owner. */
export function completeProjectExecutionOwnership(scope: RuntimeOwnership, input: {
  /** Only a served runtime queues startup recovery; a one-shot runtime continues nothing. */
  readonly served: boolean
  readonly stateReleaseResources: readonly string[]
}): RuntimeShutdownOwners {
  scope.shutdown("provider-observations", "stop-runners")
  if (input.served) scope.shutdown("startup-recovery", "stop-runners")
  // The role projection resolves provider connections through session auth
  // admission, which settles inside the runtime-supervisor step, so it stops first.
  scope.sequence("session-runtime", "stop-runners", ["role-projection", "workflow-held-messages", "child-result-notices", "runtime-supervisor", "workflow-hosts", "session-store", "capacity-waits-profile-recheck", "capacity-waits", "auth-session-admission"])
  scope.sequence("durable-state", "flush-durable-state", [
    // Every runner stopped in an earlier phase and left its environment.
    ...(input.served ? ["execution-environments"] : []),
    "transcript-cache",
    "subscription-spend-consent-notification-materializer",
    "auth-attention-publisher",
    "model-payer-notices",
    "module-services",
    "event-store-writer-lane",
  ])
  scope.shutdown("provider-availability", "dispose-availability")
  scope.shutdown("persistent-process-client", "close-client-streams")
  // Reports the repeats of a delivery failure that later producers can still add to.
  scope.shutdown("notification-delivery-failures", "release-state")
  // Measures the shutdown too, so it stops in the last phase.
  scope.shutdown("event-loop-lag-sampler", "release-state")
  scope.sequence("background-runtime", "close-client-streams", ["background-lane", "background-process-client"])
  scope.shutdown("streaming-edit-validation", "close-client-streams")
  scope.sequence("frontend-projection", "close-client-streams", [
    // Publishes to the bus, so it stops before the bus does.
    "settlement-wake",
    "definition-availability-subscription",
    "definition-availability-agent-types",
    "provider-observations-availability-fold", "provider-observations-capability-subscription",
    "subscription-usage-publication-subscription",
    "auth-free-plan-reconciliation",
    "subscription-spend-consent-materialization-listener",
    "auth-profile-watcher",
    "auth-file-watchers",
    "auth-external-login-observations",
    "auth-project-profile-subscription",
    "chat-default-profiles-subscription",
    "module-selection-subscription",
    "custom-providers-subscription",
    "local-providers-subscription",
    "auth-capability-subscription",
    "auth-session-subscription",
    "auth-login",
    "runtime-config-projection",
    "module-projection",
    "git-ai-attribution-projection",
    "module-transports",
    "git-ai-attribution-service",
    "output-projection", "kept-output-projection", "status-projection", "budget-projection", "question-projection",
    "wait-activity",
    // Both read the started agents, so the owner of those stops after them.
    "module-protocol-runtimes", "background-index", "started-agent-states",
    "definition-root-watch",
    "command-catalog",
    "command-usage-projection",
    "runtime-ui-bus",
    "runtime-summary-projection",
    "frontend-projection",
  ])
  scope.sequence("project-state-generation", "release-state", [
    "auth-refresh-coordinator",
    "auth-eligibility-preparation",
    "auth-runtime-core",
    // After every engine stopped in an earlier phase, so no engine still uses a token login's directory.
    "auth-headless-snapshot",
    "auth-provider-models",
    "runtime-config",
    ...input.stateReleaseResources,
  ])
  return scope.complete()
}

/** Return the phase owner or fail composition if the project has no such owner. */
export function requireShutdownOwner(owners: readonly RuntimeShutdownOwner[], name: string): RuntimeShutdownOwner {
  const owner = owners.find((candidate) => candidate.owner === name)
  if (owner === undefined) throw new Error(`Runtime shutdown owner '${name}' is missing`)
  return owner
}
