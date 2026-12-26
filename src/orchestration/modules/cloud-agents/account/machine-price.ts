import { Option, Schema } from "effect"
import { AwsError } from "../aws/aws-error.js"

/** The size of every cloud machine. AWS bills this baseline, and more only while a machine uses more. */
export const MACHINE_MEMORY_MIB = 2_048
const MACHINE_VCPUS = 1

const MEMORY_GROUP = "AWS-Lambda-MicroVM-Memory-GB-Second-ARM"
const VCPU_GROUP = "AWS-Lambda-MicroVM-vCPU-Second-ARM"

const decodePriceList = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  products: Schema.Record(Schema.String, Schema.Struct({ attributes: Schema.Struct({ group: Schema.optionalKey(Schema.String) }) })),
  terms: Schema.Struct({ OnDemand: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Struct({
    priceDimensions: Schema.Record(Schema.String, Schema.Struct({ pricePerUnit: Schema.Struct({ USD: Schema.optionalKey(Schema.String) }) })),
  }))) }),
})))

const decodeRegionIndex = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ regions: Schema.Record(Schema.String, Schema.Unknown) })))

/** The regions that a person can choose from, from AWS's public price list. Not each of them has cloud machines, which
 *  only `machineHourPrice` can say. Empty when AWS does not answer. */
export async function lambdaRegions(request: typeof fetch, signal: AbortSignal): Promise<readonly string[]> {
  try {
    const response = await request("https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/region_index.json", { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) })
    return Object.keys(Option.getOrUndefined(decodeRegionIndex(await response.text()))?.regions ?? {}).toSorted()
  } catch {
    signal.throwIfAborted()
    return []
  }
}

/** The price of one machine hour in USD from AWS's public price list, or undefined when AWS offers no cloud
 *  machines in `region`. */
export async function machineHourPrice(region: string, request: typeof fetch, signal: AbortSignal): Promise<number | undefined> {
  const fault = (detail: string): AwsError => new AwsError({ kind: "service-fault", permission: "the public price list", detail })
  let response: Response
  let text: string
  try {
    response = await request(`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/${region}/index.json`, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
    text = await response.text()
  } catch {
    signal.throwIfAborted()
    throw fault("It did not answer.")
  }
  // The list has one file for each region that has any Lambda price.
  if (response.status === 403 || response.status === 404) return undefined
  const prices = response.ok ? Option.getOrUndefined(decodePriceList(text)) : undefined
  if (prices === undefined) throw fault(`Flywheel cannot read the answer (HTTP status ${response.status}).`)
  const perSecond = (group: string): number => {
    const product = Object.entries(prices.products).find(([, { attributes }]) => attributes.group === group)?.[0]
    const [term] = Object.values(product === undefined ? {} : prices.terms.OnDemand[product] ?? {})
    return Number(Object.values(term?.priceDimensions ?? {})[0]?.pricePerUnit.USD)
  }
  const hour = 3_600 * (perSecond(MEMORY_GROUP) * MACHINE_MEMORY_MIB / 1_024 + perSecond(VCPU_GROUP) * MACHINE_VCPUS)
  return Number.isNaN(hour) ? undefined : hour
}
