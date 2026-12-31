import type { ModelSpeed } from "../../../../infra/providers/llm/models/model-speed.js"
import { accessProviderCandidateKey, offersFast, type AccessProviderCandidate, type AccessProviderCandidateAttribution, type AdmittedFailoverPlan, type FailoverPlan } from "../../../../infra/providers/llm/access/access-provider.js"
import { canonicalModelId } from "../../../../infra/providers/model-id.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { candidateCredentialLineage, type EffectiveProviderConnection } from "./client-factory.js"
import { candidateReadiness, type CandidateReadiness } from "./failover-client.js"
import type { ProviderAvailabilityOwner, RequestAdmission } from "./provider-availability-types.js"
import { getSharedProviderAvailability } from "./shared-provider-availability.js"

const log = Log.create({ service: "serving-candidates" })

/** The captured account that a request would be admitted on. */
interface ServingCapture {
  readonly connection: EffectiveProviderConnection
  readonly requestAdmission: (candidates: readonly AccessProviderCandidate[]) => Promise<RequestAdmission>
}

/** The candidate that a request for a model would ask now. */
interface ServingCandidate {
  readonly attribution: AccessProviderCandidateAttribution
  readonly fastAttribution?: AccessProviderCandidateAttribution
  /** False while a rate limit or an outage stands on the candidate, or while no request rechecked its provider after
   *  an outage. A request still asks it, but nothing yet says that it can serve again. */
  readonly untroubled: boolean
}

/** The candidate that a request would ask for each plan's model now, by the readiness rule a request walk applies: the
 *  first ready candidate, else the first troubled one, else the first that waits on a quota recheck. The availability
 *  binding is new, so it reads the shared authority once, now, for every plan: the accounts' rows and each plan
 *  model's own rows on them. A model that no candidate can serve has no entry. `providerAvailability` overrides the process-wide owner in tests. */
export async function servingCandidates(capture: ServingCapture, plans: readonly AdmittedFailoverPlan[], providerAvailability?: ProviderAvailabilityOwner): Promise<ReadonlyMap<string, ServingCandidate>> {
  const serving = new Map<string, ServingCandidate>()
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
      const choose = (rows: typeof readiness) => {
        const first = (kind: CandidateReadiness["kind"]) => rows.find((entry) => entry.readiness.kind === kind)
        return first("ready") ?? first("troubled") ?? first("pending")
      }
      const chosen = choose(readiness)
      if (chosen === undefined) continue
      const { kind } = chosen.readiness
      const fastAttribution = offersFast(chosen.attribution) ? chosen.attribution : choose(readiness.filter(({ attribution }) => offersFast(attribution)))?.attribution
      serving.set(plan.model, { attribution: chosen.attribution, ...(fastAttribution ? { fastAttribution } : {}), untroubled: kind !== "troubled" && !(kind === "ready" && chosen.readiness.serviceProbeDue) })
    }
  } catch (error) {
    // A request on these accounts would refuse for the same reason; the reader still names the models and marks none.
    log.warn("could not read which providers serve now", { profileId: connection.profileId, error: errorMessage(error) })
    serving.clear()
  }
  return serving
}

/** Fast is active when a seat requests it and any eligible route offers it, including a spent one. */
export function withRunsFast<Seat extends { readonly model: string; readonly speed?: ModelSpeed }>(
  seats: readonly Seat[],
  plan: (model: string) => FailoverPlan,
): readonly (Seat & { readonly runsFast?: true })[] {
  const asked = new Set(seats.flatMap(({ model, speed }) => speed === undefined ? [] : [canonicalModelId(model)]))
  const fast = new Set([...asked].map(plan).flatMap((planned) =>
    planned.kind === "admitted" && planned.candidateAttributions.some(offersFast) ? [planned.model] : []))
  return seats.map((seat) => seat.speed !== undefined && fast.has(canonicalModelId(seat.model)) ? { ...seat, runsFast: true } : seat)
}
