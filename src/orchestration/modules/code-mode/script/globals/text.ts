import { Host } from "psychoscript/effect"
import { valueText } from "../../result-format.js"
import { toJson } from "../tool-argument.js"
import type { RunContext } from "./run-context.js"

/** `text(value)`: writes one output item, a string as is and any other value as compact JSON. */
export const text = (run: RunContext) => Host.fn(([value]) => run.writeText(valueText(toJson(value))))
