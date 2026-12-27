import { authStatusReading, providerStatusReading, type AuthStatusInput } from "../../../protocol/client/auth/auth-status-state.js"

export type AuthStatusPresentation = ReturnType<typeof authStatusReading> & { readonly configured: boolean }

export function authStatusPresentation(status: AuthStatusInput): AuthStatusPresentation {
  const configured = status.source === "stored_key" || status.source === "oauth" || status.source === "keyless"
  return { configured, ...authStatusReading(status) }
}

export function providerModuleValue(status: AuthStatusInput | undefined): string {
  return `On - ${providerStatusReading(status).text}`
}
