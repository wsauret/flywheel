---
description: Use for Effect resources, fibers, typed errors, retries, caches and disposal.
---

# Effect Lifecycle

Input: the Effect-owned resource, acquisition point, consumers, cancellation sources, typed errors, and shutdown boundary.

Check signatures and defaults in `node_modules/effect/src` against the version Flywheel pins in `package.json`. Probe the installed API before relying on its behavior.

Assign one lifecycle owner beside the domain code. Keep business decisions, durable state and UI reactivity outside Effect. Acquire with a scoped Effect primitive and pair release in the same owner. Keep child work in structured concurrency. Define Promise and callback bridges with cancellation in both directions.

- Map external failures once to an exhaustive union of tagged domain errors. Recover only from the tags the caller can handle. Only a confirmed miss means absence. `Effect.option` also turns a typed outage into `None`. Require explicit credentials, policy and authority. A `Context.Reference` default can hide a missing provider.
- Retry only transient failures of operations proven safe to repeat. Bound attempts and apply the same concurrency gates, rate limits and usage accounting to every dispatch. On exhaustion, return the failure unless the contract defines a valid fallback. `HttpClient.withRateLimiter` retries 429 responses without a cap by default. Set finite `times`, or `times: 0` when another owner controls retries or replay is unsafe. Test the request count and surface the final 429 even when it arrives as a response rather than an error.
- `Cache.make` retains failures without expiry by default. Choose a lifetime for each outcome. Use `Cache.makeWith(lookup, { capacity, timeToLive })` with zero lifetime for transient failures. Verify that a lookup after recovery sees fresh data.

Order shutdown as: stop admission; interrupt and await children; flush required durable work; dispose projections and roots; close logging. Test normal completion, interruption, acquisition failure, and repeated disposal.

Stop when every resource has one owner and every exit path reaches an awaited release. Return ownership map, acquisition and release path, error model, shutdown order, and verification evidence or review findings. On failure, report the unowned resource, uninterruptible bridge, or unverifiable shutdown edge. Never add parallel state ownership or fire-and-forget disposal.