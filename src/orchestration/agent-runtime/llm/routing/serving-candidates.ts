import type { ModelSpeed } from "../../../../infra/providers/llm/models/model-speed.js"
import { accessProviderCandidateKey, type AccessProviderCandidate, type AccessProviderCandidateAttribution, type AdmittedFailoverPlan, type FailoverPlan } from "../../../../infra/providers/llm/access/access-provider.js"
import { canonicalModelId } from "../../../../infra/providers/model-id.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { candidateCredentialLineage, type EffectiveProviderConnection } from "./client-factory.js"
import { candidateReadiness } from "./failover-client.js"
import type { ProviderAvailabilityOwner, RequestAdmission } from "./provider-availability-types.js"
import { getSharedProviderAvailability } from "./shared-provider-availability.js"

const log = Log.create({ service: "serving-candidates" })

/** The captured account that a request would be admitted on. */
interface ServingCapture {
  readonly connection: EffectiveProviderConnection
  readonly requestAdmission: (candidates: readonly AccessProviderCandidate[]) => Promise<RequestAdmission>
}

/** The candidate that would serve each plan's model now, by the readiness rule a request walk applies: the first
 *  ready candidate, else the first that waits on a recheck. The availability binding is new, so it reads the shared
 *  authority once, now, for every plan: the accounts' rows and each plan model's own rows on them. A model that no
 *  candidate can serve has no entry. `providerAvailability` overrides the process-wide owner in tests. */
export async function servingCandidates(capture: ServingCapture, plans: readonly AdmittedFailoverPlan[], providerAvailability?: ProviderAvailabilityOwner): Promise<ReadonlyMap<string, AccessProviderCandidateAttribution>> {
  const serving = new Map<string, AccessProviderCandidateAttribution>()
  const candidates = [...new Map(plans.flatMap((plan) => plan.candidates).map((candidate) => [accessProviderCandidateKey(candidate), candidate])).values()]
  const modelsByCandidate = new Map<string, string[]>()
  for (const plan of plans) {
    for (const candidate of plan.candidates) {
      const key = accessProviderCandidateKey(candidate)
      const models = modelsByCandidate.get(key) ?? []
      if (!models.includes(plan.model)) models.push(plan.model)
      modelsByCandidate.set(key, models)
    }
  }
  if (candidates.length === 0) return serving
  const { connection } = capture
  try {
    const requestAdmission = await capture.requestAdmission(candidates)
    const availability = (providerAvailability ?? getSharedProviderAvailability()).forCandidates(connection.profileId, candidates, (candidate) => modelsByCandidate.get(accessProviderCandidateKey(candidate)) ?? [])
    availability.refreshProjection()
    for (const plan of plans) {
      const inputs = {
        availability,
        model: plan.model,
        family: plan.family,
        conditions: connection.auth.conditions ?? [],
        credentialLineage: (candidate: AccessProviderCandidate) => candidateCredentialLineage(connection, candidate),
        subscriptionSpendAuthorizationFor: requestAdmission.subscriptionSpendAuthorizationFor,
        ...(requestAdmission.subscriptionAllowanceFor === undefined ? {} : { subscriptionAllowanceFor: requestAdmission.subscriptionAllowanceFor }),
      }
      const readiness = plan.candidateAttributions.map((attribution) => ({ attribution, readiness: candidateReadiness(attribution.candidate, inputs) }))
      const chosen = readiness.find((entry) => entry.readiness.kind === "ready") ?? readiness.find((entry) => entry.readiness.kind === "pending")
      if (chosen !== undefined) serving.set(plan.model, chosen.attribution)
    }
  } catch (error) {
    // A request on these accounts would refuse for the same reason; the reader still names the models and marks none.
    log.warn("could not read which providers serve now", { profileId: connection.profileId, error: errorMessage(error) })
    serving.clear()
  }
  return serving
}

/** Marks each seat that asks for Fast and whose serving route offers it: the one derivation of `runsFast`
 *  (PI-MODEL-106). Readiness is read only for a model whose candidates disagree on Fast, such as a subscription
 *  without it before an API with it. While nothing serves such a model, its first candidate decides. */
export async function withRunsFast<Seat extends { readonly model: string; readonly speed?: ModelSpeed }>(
  seats: readonly Seat[],
  capture: ServingCapture & { readonly plan: (model: string) => FailoverPlan },
  providerAvailability?: ProviderAvailabilityOwner,
): Promise<readonly (Seat & { readonly runsFast?: true })[]> {
  const offersFast = (attribution: AccessProviderCandidateAttribution | undefined) => attribution?.resolvedModelMetadata?.fast !== undefined
  const asked = new Set(seats.flatMap(({ model, speed }) => speed === undefined ? [] : [canonicalModelId(model)]))
  const plans = [...asked].map(capture.plan).filter((plan) => plan.kind === "admitted")
  const contested = plans.filter(({ candidateAttributions }) => candidateAttributions.some(offersFast) && !candidateAttributions.every(offersFast))
  const serving = await servingCandidates(capture, contested, providerAvailability)
  const fast = new Set(plans.filter((plan) => offersFast(serving.get(plan.model) ?? plan.candidateAttributions[0])).map((plan) => plan.model))
  return seats.map((seat) => seat.speed !== undefined && fast.has(canonicalModelId(seat.model)) ? { ...seat, runsFast: true } : seat)
}
