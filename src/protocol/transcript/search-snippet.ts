/** One run of a search snippet: words that matched the query, or the text around them. */
export interface SnippetPart {
  readonly text: string
  readonly match: boolean
}

/** Keep the bracketed wire format, escaping literal brackets before replacing the index's match delimiters. */
export function transcriptSnippet(marked: string): string {
  return marked.replaceAll("%", "%25").replaceAll("[", "%5B").replaceAll("]", "%5D")
    .replaceAll("\uE000", "[").replaceAll("\uE001", "]")
}

/** Decode literal punctuation only after splitting Find hits, not session-list snippets. */
export function transcriptSnippetParts(snippet: string): SnippetPart[] {
  return snippetParts(snippet).map(({ text, match }) => ({
    text: text.replaceAll("%5B", "[").replaceAll("%5D", "]").replaceAll("%25", "%"), match,
  }))
}

/** A search snippet's bracketed matches, as the conversation index marks them, split for emphasis. */
export function snippetParts(snippet: string): SnippetPart[] {
  return snippet.split(/(\[[^\]]*\])/).filter((part) => part.length > 0).map((part) =>
    part.startsWith("[") && part.endsWith("]") ? { text: part.slice(1, -1), match: true } : { text: part, match: false })
}

/** Ignore emphasis and cut marks. When the two passages start alike, the
 *  standing line only adds information if its first difference fits. */
export function excerptRepeatsSnippet(snippet: string, excerpt: string, fits?: (text: string) => boolean): boolean {
  const passage = (text: string) => text.replace(/\s+/g, " ").trim().replace(/^(?:…|\.\.\.)|(?:…|\.\.\.)$/g, "").trim()
  const match = passage(snippetParts(snippet).map(part => part.text).join(""))
  const shown = passage(excerpt)
  if (!match || !shown) return false
  if (shown.includes(match) || match.includes(shown)) return true
  if (!fits || match[0] !== shown[0] || fits(shown)) return false
  let prefix = ""
  for (const letter of shown) {
    const differs = !match.startsWith(letter, prefix.length)
    prefix += letter
    if (differs) return !fits(prefix + "…")
  }
  return false
}
