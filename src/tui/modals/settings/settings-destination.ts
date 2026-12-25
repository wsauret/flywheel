import type { SurfacePlace } from "../../../protocol/commands/command-catalog-protocol-types.js"
import type { PromptSectionSwitch } from "../../../protocol/settings/prompt-sections.js"

export type SettingsDestination =
  | { readonly kind: "root" }
  /** The switches of the built-in instructions on one of them, over the modal that asked, so that Back returns to it. */
  | { readonly kind: "prompt-section"; readonly section: PromptSectionSwitch }
  | { readonly kind: "models" }
  | { readonly kind: "available-models" }
  | { readonly kind: "active-profile" }
  | { readonly kind: "auth" }
  | { readonly kind: "auth-provider"; readonly providerId: string }
  | {
    readonly kind: "auth-account"
    readonly providerId: string
    readonly accountCorrelationId: string
    readonly envelopeId?: string
  }

/** Where this terminal opens a place inside Settings that a command names. */
export function settingsPlace(place: SurfacePlace): SettingsDestination {
  switch (place) {
    case "authentication": return { kind: "auth" }
  }
}

export type OpenSettingsDestination = (destination: SettingsDestination) => Promise<void>
