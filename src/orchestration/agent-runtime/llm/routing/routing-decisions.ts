import { Log } from "../../../../infra/diagnostics/log.js";
import type { AccessProviderId } from "../../../../infra/providers/llm/access/access-provider.js";

const log = Log.create({ service: "provider-failover" });

export interface PassedCandidate {
  readonly provider: AccessProviderId;
  readonly reason: string;
}

/** Where one serving walk ended: the candidate it chose after passing
 *  others, the first candidate with none passed, or a refusal. */
type RoutingDecision =
  | { readonly kind: "served"; readonly model: string; readonly chosen: AccessProviderId; readonly passed: readonly PassedCandidate[] }
  | { readonly kind: "refused"; readonly model: string; readonly passed: readonly PassedCandidate[] };

/** The routing decisions of one admitted client's requests. */
export interface RoutingDecisions {
  record(decision: RoutingDecision): void;
}

/** The identity of a decision: the model, the chosen candidate, and the set
 *  of passed candidates with their reasons, in any order. */
function routingKey(decision: RoutingDecision): string {
  const passed = decision.passed.map(({ provider, reason }) => `${provider}\0${reason}`).toSorted();
  return JSON.stringify([decision.model, decision.kind === "served" ? decision.chosen : null, passed]);
}

/** Records a routing decision only when it differs from the last one. A
 *  standing condition, such as a spent quota or an unaffordable candidate,
 *  passes a candidate on every request while it lasts; the change is the
 *  decision, and each request that repeats it is DEBUG. A request its first
 *  candidate serves records only when it ends a reroute or a refusal, with
 *  how many requests the ended decision covered. */
export function createRoutingDecisions(): RoutingDecisions {
  let last: { readonly key: string; requests: number } | undefined;
  return {
    record(decision) {
      const key = routingKey(decision);
      const fields = { model: decision.model, ...(decision.kind === "served" ? { chosen: decision.chosen } : {}), passed: decision.passed };
      if (last?.key === key) {
        last.requests += 1;
        log.debug("provider request routed as before", fields);
        return;
      }
      const previousRequests = last?.requests;
      last = { key, requests: 1 };
      if (decision.kind === "refused") log.warn("provider request refused", fields);
      else if (decision.passed.length > 0) log.info("provider request rerouted", fields);
      else if (previousRequests !== undefined) log.info("provider request routing restored", { model: decision.model, chosen: decision.chosen, previousRequests });
    },
  };
}
