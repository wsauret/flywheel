import type { FrontendToolEntry } from "../runtime/app-service-types.js"

/** A script anchors its calls but is never a row (PI-INTERACTION-149). An old contract lookup shares its name. */
export function isScriptCarrier(member: Pick<FrontendToolEntry, "name" | "action">): boolean {
  return member.name === "code" && member.action !== "search"
}
