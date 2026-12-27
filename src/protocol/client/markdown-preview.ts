import { getDefaults, Lexer, Parser, Tokenizer, type Tokens } from "marked"

// Marked otherwise reads __init__ and the stars between two file globs as emphasis.
class PreviewTokenizer extends Tokenizer {
  override escape(source: string): Tokens.Escape | undefined {
    const raw = /^(?:__\w+__|\*+\/(?=\*)|\*+(?=\.\w))/.exec(source)?.[0]
    return raw ? { type: "escape", raw, text: raw } : super.escape(source)
  }
}

/** The first substantive line of model Markdown, as text for a compact row.
 *  Keep code literal and leave clipping to the surface that knows its width. */
export function markdownPreview(content: string): string {
  let fenced = false
  for (const [source] of content.matchAll(/[^\r\n]+/g)) {
    const trimmed = source.trim()
    if (!trimmed) continue
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      fenced = !fenced
      continue
    }
    if (fenced) return trimmed
    const line = trimmed.replace(/^(?:(?:#{1,6}|[-+*]|\d+[.)])\s+|>\s*)+/, "")
    if (!line || /^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) continue
    if (!/[`*_[~<\\]/.test(line)) return line
    // The terminal renderer configures the global Marked instance for its own tokens.
    const parser = new Parser(getDefaults())
    const tokens = Lexer.lexInline(line, { ...getDefaults(), tokenizer: new PreviewTokenizer() })
    return parser.parseInline(tokens, parser.textRenderer)
  }
  return ""
}
