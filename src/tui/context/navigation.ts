import { createContext, useContext } from "solid-js"

type NavigateUriFn = (uri: string) => void

const NavigationContext = createContext<NavigateUriFn>()
const TranscriptPlaceContext = createContext<(open: () => void) => void>((open) => open())

export const NavigationProvider = NavigationContext.Provider

/** Runs each open that starts in a transcript once that transcript's chat is in
 *  front. A transcript is in front already unless a preview shows it, so only a
 *  preview provides this. */
export const TranscriptPlaceProvider = TranscriptPlaceContext.Provider

export function useTranscriptPlace(): (open: () => void) => void {
  return useContext(TranscriptPlaceContext)
}

/** Follows a link from the transcript that holds it. */
export function useNavigateUri(): NavigateUriFn | undefined {
  const navigateUri = useContext(NavigationContext)
  const openHere = useTranscriptPlace()
  return navigateUri && ((uri) => openHere(() => navigateUri(uri)))
}
