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
