/** The separator in recorded provider failures, including those already in history. */
export const PROVIDER_DETAIL_MARKER = "Provider detail: "

/** Split only the first marker. Everything after it is literal provider text. */
export function splitFailureText(text: string): { readonly message: string; readonly providerWords?: string } {
  const marker = text.indexOf(" " + PROVIDER_DETAIL_MARKER)
  return marker < 0 ? { message: text } : {
    message: text.slice(0, marker),
    providerWords: text.slice(marker + 1 + PROVIDER_DETAIL_MARKER.length),
  }
}
