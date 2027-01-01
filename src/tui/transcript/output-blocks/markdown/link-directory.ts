import { type Accessor, createContext, useContext } from "solid-js"

/** The directory that the relative paths of a transcript mean. Without a
 *  provider nothing states it, so a relative path in code is no link. */
const LinkDirectoryContext = createContext<Accessor<string | undefined>>(() => undefined)

export const LinkDirectoryProvider = LinkDirectoryContext.Provider

export function useLinkDirectory(): Accessor<string | undefined> {
  return useContext(LinkDirectoryContext)
}
