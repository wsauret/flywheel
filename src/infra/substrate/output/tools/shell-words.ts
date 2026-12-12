/** One simple command of a shell line, as far as a display needs it. The
 *  parser is for presentation only: it never fails, and a construct it does
 *  not model degrades to plain words instead of hiding the command. */
export interface ShellCommand {
  /** Its words without their quotes, with expansions kept as written. */
  readonly words: readonly string[]
  /** Source offset of its first word. */
  readonly start: number
}

interface Word {
  readonly text: string
  readonly quoted: boolean
  /** Source offset where the word starts. */
  readonly start: number
}

const LEADING_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"])
const CLOSING_KEYWORDS = new Set(["done", "fi", "esac", "}"])
const DECLARATIONS = new Set(["export", "local", "declare", "readonly", "typeset"])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** What one step of a `ShellScanner` read. */
export interface ShellScanStep {
  /** Commands whose words ended in this step, in execution order: the
   *  commands of a substitution come before the command that uses its
   *  output, and a heredoc body line ends no command. */
  readonly parsed: readonly ShellCommand[]
  /** Where the top-level command or heredoc line being read starts. No
   *  command parsed later starts before it, and `slice` reads from it until
   *  the next step. It never moves behind the first character of the step
   *  that moves it: it moves only past a character that the step read. */
  readonly floor: number
}

/** A scan step: it yields each time it needs a character that has not
 *  arrived, and returns its result once it has read what it needs. */
type Scan<T = void> = Generator<void, T, void>

/** A shell line scanner for a command that arrives in pieces: each
 *  `advance` reads only the appended text, and `finish` ends the source. The
 *  scanner suspends where it needs a character that has not arrived, so every
 *  construct, a quote or heredoc line included, resumes where it stopped. */
export class ShellScanner {
  private readonly commands: ShellCommand[] = []
  /** The heredocs the line being read opened, whose bodies follow it. */
  private readonly heredocs: { delimiter: string; stripTabs: boolean }[] = []
  private readonly run: Scan
  /** The unread source and the text the scan still slices: positions are
   *  absolute source offsets, and `window` starts at offset `base`. */
  private window = ""
  private base = 0
  private i = 0
  /** Where the top-level command or heredoc line being read starts; the
   *  window keeps text from here, since no scan state refers before it. */
  private floor = 0
  private ended = false
  private parsedCount = 0

  constructor() {
    this.run = this.list(undefined)
  }

  /** Reads the text appended to the source. */
  advance(text: string): ShellScanStep {
    if (this.floor > this.base) {
      this.window = this.window.slice(this.floor - this.base)
      this.base = this.floor
    }
    this.window += text
    this.run.next()
    return this.step()
  }

  /** Ends the source: a construct still open closes as it stands. */
  finish(): ShellScanStep {
    this.ended = true
    this.run.next()
    return this.step()
  }

  /** Source text between two absolute offsets that the scan has read since
   *  the top-level command or heredoc line it reads now started. */
  slice(from: number, to: number): string {
    return this.window.slice(from - this.base, to - this.base)
  }

  /** The absolute offset after the last source character. */
  get end(): number {
    return this.base + this.window.length
  }

  private step(): ShellScanStep {
    const parsed = this.commands.slice(this.parsedCount)
    this.parsedCount = this.commands.length
    return { parsed, floor: this.floor }
  }

  private at(k: number): string {
    return this.window.charAt(k - this.base)
  }

  /** Whether the character at `k` exists, suspending until it arrives or the source ends.
   *  @yields {void} While the character has not arrived. */
  private *has(k: number): Scan<boolean> {
    while (k >= this.end && !this.ended) yield
    return k < this.end
  }

  /** The offset of the next `char` from `from`, or the end of the source,
   *  reading each arriving character once.
   *  @yields {void} While no `char` has arrived and the source has not ended. */
  private *seek(char: string, from: number): Scan<number> {
    let scanned = from
    for (;;) {
      const found = this.window.indexOf(char, scanned - this.base)
      if (found >= 0) return found + this.base
      scanned = Math.max(scanned, this.end)
      if (this.ended) return this.end
      yield
    }
  }

  /** Read commands until the unquoted terminator of a substitution, or to the end.
   *  @yields {void} While the next character has not arrived. */
  private *list(terminator: ")" | "`" | undefined): Scan {
    const top = terminator === undefined
    let words: Word[] = []
    let depth = 0
    const endCommand = () => {
      this.closeCommand(words)
      words = []
      if (top) this.floor = this.i
    }
    while (this.i < this.end || (yield* this.has(this.i))) {
      const char = this.at(this.i)
      if (char === terminator && (terminator === "`" || depth === 0)) {
        this.i++
        break
      }
      if (char === "\\" && (yield* this.has(this.i + 1)) && this.at(this.i + 1) === "\n") this.i += 2
      else if (char === "\n") {
        this.i++
        endCommand()
        yield* this.readHeredocs(top)
      } else if (/\s/.test(char)) {
        // Every blank that ends a word separates words here, or a blank such
        // as a no-break space would end each word before it starts.
        this.i++
      } else if (char === "#") {
        while ((this.i < this.end || (yield* this.has(this.i))) && this.at(this.i) !== "\n") this.i++
      } else if (char === ";") {
        this.i += (yield* this.has(this.i + 1)) && this.at(this.i + 1) === ";" ? 2 : 1
        endCommand()
      } else if (char === "&" && (yield* this.has(this.i + 1)) && this.at(this.i + 1) === ">") yield* this.redirect()
      else if (char === "&") {
        this.i += this.at(this.i + 1) === "&" ? 2 : 1
        endCommand()
      } else if (char === "|") {
        // `||` and `|&` read as one operator.
        this.i += (yield* this.has(this.i + 1)) && /[|&]/.test(this.at(this.i + 1)) ? 2 : 1
        endCommand()
      } else if (char === "(") {
        this.i++
        depth++
        endCommand()
      } else if (char === ")") {
        this.i++
        depth = Math.max(0, depth - 1)
        endCommand()
      } else if ((char === "<" || char === ">") && (yield* this.has(this.i + 1)) && this.at(this.i + 1) === "(") {
        const start = this.i
        this.i += 2
        yield* this.list(")")
        words.push({ text: this.slice(start, this.i), quoted: false, start })
      } else if (char === "<" || char === ">") yield* this.redirect()
      else {
        const word = yield* this.word(terminator)
        const at = this.at(this.i)
        if (/^\d+$/.test(word.text) && !word.quoted && (at === "<" || at === ">")) yield* this.redirect()
        else words.push(word)
      }
    }
    this.closeCommand(words)
  }

  /** Read one redirection operator and its target.
   *  @yields {void} While the next character has not arrived. */
  private *redirect(): Scan {
    const both = this.at(this.i) === "&"
    if (both) this.i++
    const op = this.at(this.i)
    this.i++
    yield* this.has(this.i + 1)
    if (op === "<" && this.at(this.i) === "<" && this.at(this.i + 1) === "<") {
      this.i += 2
      yield* this.skipBlanks()
      yield* this.word(undefined)
      return
    }
    if (op === "<" && this.at(this.i) === "<") {
      this.i++
      const stripTabs = this.at(this.i) === "-"
      if (stripTabs) this.i++
      yield* this.skipBlanks()
      this.heredocs.push({ delimiter: (yield* this.word(undefined)).text, stripTabs })
      return
    }
    if (op === ">" && (this.at(this.i) === ">" || this.at(this.i) === "|")) this.i++
    yield* this.has(this.i)
    if (this.at(this.i) === "&") {
      this.i++
      while ((yield* this.has(this.i)) && /[\d-]/.test(this.at(this.i))) this.i++
      return
    }
    yield* this.skipBlanks()
    yield* this.word(undefined)
  }

  private *skipBlanks(): Scan {
    while ((yield* this.has(this.i)) && (this.at(this.i) === " " || this.at(this.i) === "\t")) this.i++
  }

  /** Skips the bodies of the heredocs the finished line opened, in the order it opened them.
   *  @yields {void} While the next body line has not arrived. */
  private *readHeredocs(top: boolean): Scan {
    for (const heredoc of this.heredocs.splice(0)) {
      while (this.i < this.end || (yield* this.has(this.i))) {
        if (top) this.floor = this.i
        const end = yield* this.seek("\n", this.i)
        const line = this.slice(this.i, end)
        this.i = end < this.end ? end + 1 : end
        if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break
      }
    }
    if (top) this.floor = this.i
  }

  private *word(terminator: ")" | "`" | undefined): Scan<Word> {
    const start = this.i
    let text = ""
    let quoted = false
    while (this.i < this.end || (yield* this.has(this.i))) {
      const char = this.at(this.i)
      if (/[\s;&|()<>]/.test(char) || char === terminator) break
      if (char === "'") {
        quoted = true
        const end = yield* this.seek("'", this.i + 1)
        text += this.slice(this.i + 1, end)
        this.i = end < this.end ? end + 1 : end
      } else if (char === '"') {
        quoted = true
        this.i++
        while ((this.i < this.end || (yield* this.has(this.i))) && this.at(this.i) !== '"') {
          const inner = this.at(this.i)
          if (inner === "\\" && (yield* this.has(this.i + 1)) && /["\\$`\n]/.test(this.at(this.i + 1))) {
            text += this.at(this.i + 1)
            this.i += 2
          } else if (inner === "$" || inner === "`") text += yield* this.expansion()
          else {
            text += inner
            this.i++
          }
        }
        this.i++
      } else if (char === "\\") {
        yield* this.has(this.i + 1)
        if (this.at(this.i + 1) !== "\n") text += this.at(this.i + 1)
        this.i += 2
      } else if (char === "$" || char === "`") text += yield* this.expansion()
      else {
        text += char
        this.i++
      }
    }
    return { text, quoted, start }
  }

  /** One `$` or backtick expansion, as written. A substitution's commands join the line.
   *  @yields {void} While the next character has not arrived. */
  private *expansion(): Scan<string> {
    const start = this.i
    if (this.at(this.i) === "`") {
      this.i++
      yield* this.list("`")
      return this.slice(start, this.i)
    }
    yield* this.has(this.i + 2)
    const next = this.at(this.i + 1)
    if (next === "(" && this.at(this.i + 2) === "(") {
      let depth = 0
      for (this.i += 1; yield* this.has(this.i); this.i++) {
        if (this.at(this.i) === "(") depth++
        else if (this.at(this.i) === ")" && --depth === 0) break
      }
      this.i++
    } else if (next === "(") {
      this.i += 2
      yield* this.list(")")
    } else if (next === "{") {
      const end = yield* this.seek("}", this.i)
      this.i = end < this.end ? end + 1 : end
    } else {
      let nameEnd = this.i + 1
      while ((yield* this.has(nameEnd)) && (nameEnd > this.i + 1 ? /[A-Za-z0-9_]/ : /[A-Za-z_]/).test(this.at(nameEnd))) nameEnd++
      this.i = nameEnd > this.i + 1 ? nameEnd : this.i + (/[?@#*$!\-0-9]/.test(next) ? 2 : 1)
    }
    return this.slice(start, this.i)
  }

  /** Close one simple command: drop shell grammar, loop headers, declarations,
   *  and assignments, and keep what runs. */
  private closeCommand(words: readonly Word[]): void {
    let start = 0
    while (start < words.length && !words[start]?.quoted && LEADING_KEYWORDS.has(words[start]?.text ?? "")) start++
    const head = words[start]?.text ?? ""
    const bare = words[start]?.quoted !== true
    const closes = words.length === start + 1 && CLOSING_KEYWORDS.has(head)
    if (closes || (bare && (head === "for" || DECLARATIONS.has(head)))) return
    let first = start
    while (first < words.length && ASSIGNMENT.test(words[first]?.text ?? "")) first++
    this.push(words.slice(first))
  }

  private push(words: readonly Word[]): void {
    const lead = words[0]
    if (lead !== undefined) this.commands.push({ words: words.map((word) => word.text), start: lead.start })
  }
}
