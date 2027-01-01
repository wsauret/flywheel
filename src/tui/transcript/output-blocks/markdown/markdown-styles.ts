import type { TextChunk } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"
import { BOLD, ITALIC, UNDERLINE } from "@tui/terminal/text-attributes.js"

/**
 * Per-role formatting spec consulted by `renderMarkdownToken`. Themes can override
 * any role to customize attributes and foreground colors without forking the
 * token switch.
 */
export interface StyleSpec {
  attr: number
  fg?: TextChunk["fg"]
}

export interface MarkdownStyles {
  h1: StyleSpec; h2: StyleSpec; h3: StyleSpec
  h4: StyleSpec; h5: StyleSpec; h6: StyleSpec
  strong: StyleSpec; emphasis: StyleSpec
  code: StyleSpec; codeBlock: StyleSpec
  link: StyleSpec; listMarker: StyleSpec
  blockquoteBody: StyleSpec; blockquoteBar: StyleSpec
  horizontalRule: StyleSpec; image: StyleSpec
  /** Present for an agent's prose: a bare pull request address shows its short
   *  name, and a file path in code is a link. Relative paths mean `directory`,
   *  and without one they are no links. Absent, the text shows as written. */
  references?: { readonly directory: string | undefined }
}

export function defaultMarkdownStyles(theme: Readonly<TuiTheme>): MarkdownStyles {
  const heading: StyleSpec = { attr: BOLD, fg: theme.text }
  return {
    h1: { attr: BOLD | UNDERLINE, fg: theme.text },
    h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
    strong: { attr: BOLD },
    emphasis: { attr: ITALIC },
    code: { attr: 0, fg: theme.markdownCode },
    codeBlock: { attr: 0, fg: theme.markdownCodeBlock },
    link: { attr: UNDERLINE, fg: theme.markdownLink },
    listMarker: { attr: 0, fg: theme.textMuted },
    blockquoteBody: { attr: ITALIC },
    blockquoteBar: { attr: 0, fg: theme.markdownBlockQuote },
    horizontalRule: { attr: 0, fg: theme.markdownHorizontalRule },
    image: { attr: 0, fg: theme.markdownImage },
  }
}
