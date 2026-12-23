export interface NotificationAddress {
  readonly sessionId: string
  readonly selection: { readonly runtimeId: string; readonly placementId: string }
  readonly attention: boolean
}

/** The chat that a notification's link names, or nothing for any other fragment. */
export function readNotificationAddress(hash: string): NotificationAddress | undefined {
  const values = new URLSearchParams(hash.replace(/^#/, ""))
  const sessionId = values.get("session")
  const runtimeId = values.get("runtime")
  const placementId = values.get("placement")
  if (!sessionId || !runtimeId || !placementId) return undefined
  return { sessionId, selection: { runtimeId, placementId }, attention: values.get("attention") === "question" }
}
