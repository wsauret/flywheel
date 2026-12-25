import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createSubscriptionUsageService, type SubscriptionUsageProfile } from "./subscription-usage-service.js"
import { createSubscriptionUsageServicePool, type SubscriptionUsageServicePool } from "./subscription-usage-service-pool.js"
import { peekSharedProviderAvailability } from "../../agent-runtime/llm/routing/shared-provider-availability.js"
import { foldSubscriptionUsageIntoAvailability } from "./usage-availability-fold.js"

import type { AccessProviderRegistry } from "../../config/models/access-provider-registry.js"
import type { LauncherScope } from "../../../infra/process-supervisor.js"
import type { KeyResolver } from "../../../infra/providers/auth/resolve-key.js"
import type { UsageAuthorityHost } from "../../../infra/providers/llm/usage/usage-authority-host.js"
const log = Log.create({ service: "runtime-composition" })

interface UsageOwnership {
  own<T>(name: string, resource: T, dispose: (owned: T) => Promise<void> | void): T
}

interface SubscriptionUsagePoolOptions {
  readonly registry: () => AccessProviderRegistry
  /** The initial monitoring policy; the pool owns every later replacement. */
  readonly thresholds?: readonly number[]
  readonly monitor: boolean
  /** The thread that each profile's usage authority runs on: the calling thread by default. */
  readonly authorityHost?: UsageAuthorityHost
  /** The runtime's launch authority, for a usage reader that asks a program that owns the login. */
  readonly launcher?: LauncherScope
  /** Reads the variable that a `$NAME` key names, for the usage of an account with such a key. */
  readonly resolveKey?: KeyResolver
}

/** A pool that reads subscription usage for each leased profile through the
 *  access providers of `registry`. Its caller owns its shutdown, and starts
 *  it only when it needs background monitoring. */
export function createSubscriptionUsagePool(options: SubscriptionUsagePoolOptions): SubscriptionUsageServicePool {
  return createSubscriptionUsageServicePool({
    ...(options.thresholds === undefined ? {} : { thresholds: options.thresholds }),
    create: (profile: SubscriptionUsageProfile, thresholds) => createSubscriptionUsageService({
      profile: () => profile,
      registry: options.registry,
      thresholds: () => thresholds,
      monitor: options.monitor,
      authorityHost: options.authorityHost,
      ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
      ...(options.resolveKey === undefined ? {} : { resolveKey: options.resolveKey }),
    }),
  })
}

export interface SubscriptionUsageRuntimeOptions {
  readonly own: UsageOwnership["own"]
  readonly registry: () => AccessProviderRegistry
  readonly thresholds: () => readonly number[]
  readonly monitor: boolean
  readonly onCapabilitiesChanged: (listener: () => void) => () => void
  /** The thread that each profile's usage authority runs on: the calling thread by default. */
  readonly authorityHost?: UsageAuthorityHost
  /** The runtime's launch authority, for a usage reader that asks a program that owns the login. */
  readonly launcher?: LauncherScope
  /** Reads the variable that a `$NAME` key names, for the usage of an account with such a key. */
  readonly resolveKey?: KeyResolver
}

export function createSubscriptionUsageRuntime(options: SubscriptionUsageRuntimeOptions): SubscriptionUsageServicePool {
  const pool = options.own("provider-observations", createSubscriptionUsagePool({
    registry: options.registry,
    thresholds: options.thresholds(),
    monitor: options.monitor,
    authorityHost: options.authorityHost,
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    ...(options.resolveKey === undefined ? {} : { resolveKey: options.resolveKey }),
  }), (servicePool) => { servicePool.closeAdmission(); return servicePool.settled() })
  // Publications start after the composition acquires the availability owner; a
  // publication before that has no authority to reach and states nothing.
  options.own("provider-observations-availability-fold", pool.onPublished((_profile, service) => {
    const owner = peekSharedProviderAvailability()
    const snapshot = service.snapshot()
    if (owner !== undefined && snapshot !== undefined) foldSubscriptionUsageIntoAvailability(owner, snapshot)
  }), (unsubscribe) => { unsubscribe() })
  options.own("provider-observations-capability-subscription", options.onCapabilitiesChanged(() => {
    void pool.refresh().catch((err: unknown) => {
      log.warn("subscription usage generation refresh failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
    })
  }), (unsubscribe) => { unsubscribe() })
  return pool
}
