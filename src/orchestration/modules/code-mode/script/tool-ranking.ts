// Copied from opencode packages/codemode/src/codemode/tool-runtime.ts:208-447 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e
// (MIT, THIRD-PARTY-NOTICES.md). The exact slice is in the script tests. Edits:
// - The word index that catalogs share process-wide, with its cache and its text hash, is left out. The caller holds the
//   index and passes `rank` a function that gives it.
// - `compareText` of the same upstream file is declared here, and the parts that the catalog uses are exported.
// - An entry's description needs only its path, and `rank` returns the caller's own entry type.
// - `rank` has no case for a query without words, which the catalog answers itself, and none for `entries` that are the
//   index itself, because the catalog always passes a filtered copy.
// - For the linter: the `SearchText` type, mapped types in place of `Record`, the field list and the average lengths
//   written out in place of two casts, no type on the field weights, a `for` loop in place of `forEach`, one renamed
//   parameter, the lint suppression, and the SAFETY comments.
export const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

type SearchText = { readonly [Field in SearchField]: ReadonlyArray<string> }

export type SearchEntry = {
  readonly description: { readonly path: string }
  /** Position in the full search index, for scoring through the word index. */
  readonly position: number
  /** The tool's searchable text by field, read when the word index is built. */
  readonly text: () => SearchText
  /** Words in the tool's own name (the last path segment). */
  readonly nameLength: number
}

type SearchField = "namespace" | "name" | "description" | "parameters" | "namespaceDescription"

// Standard field-weighted BM25 (k1 1.2, b 0.75) plus a preference for short names. Compared against other rankers on
// model-written and real search queries over an ~11k-tool catalog (anomalyco/evals, dumber/evals/tool-search).
const fieldWeights = {
  name: 3,
  namespace: 2,
  description: 1,
  namespaceDescription: 0.4,
  parameters: 0.3,
}
const searchFields = ["name", "namespace", "description", "namespaceDescription", "parameters"] as const
const k1 = 1.2
const lengthNormalization = 0.75
/** score × (1 + brevityBoost / words in the tool name): "users" prefers `list_users` over `list_user_groups`. */
const brevityBoost = 0.5
/** A query word of 4+ letters also matches longer words it starts with, at this weight: `term` → `terminal`. */
const prefixWeight = 0.3

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" })

/**
 * Words split at case changes and non-alphanumerics: `listUserGroups` → list, user, groups. Non-ASCII text keeps its
 * letters and is split by the Unicode word segmenter, so scripts written without spaces (`搜索记录` → 搜索, 记录) and
 * accented words still produce words.
 */
export const splitWords = (text: string): Array<string> => {
  const lower = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFC")
    .toLowerCase()
  // oxlint-disable-next-line no-control-regex -- the range is all of ASCII
  if (/^[\x00-\x7f]*$/.test(lower)) return lower.split(/[^a-z0-9]+/).filter((word) => word.length > 0)
  return Array.from(wordSegmenter.segment(lower))
    .filter((segment) => segment.isWordLike)
    .flatMap((segment) => segment.segment.split(/[^\p{L}\p{M}\p{N}]+/u))
    .filter((word) => word.length > 0)
}

/** Plural endings only, applied the same everywhere: `settings` → `setting`, `statuses` → `status`, `vms` → `vm`. */
const stem = (word: string) => {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y"
  if (word.length > 4 && /(?:ss|sh|ch|x|z|us)es$/.test(word)) return word.slice(0, -2)
  if (word.length > 2 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1)
  return word
}

/** Searchable words of a text: its split words, plus each camelCase word whole (`CronJob` → cron, job, cronjob). */
const searchWords = (text: string) =>
  splitWords(text)
    .concat((text.match(/[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*/g) ?? []).map((word) => word.toLowerCase()))
    .map(stem)

const fieldWords = (text: string, cache: Map<string, ReadonlyArray<string>>) => {
  const cached = cache.get(text)
  if (cached) return cached
  const words = searchWords(text)
  cache.set(text, words)
  return words
}

/** For each word, the tools containing it and their field-weighted, length-normalized term frequency. */
export type WordIndex = {
  readonly postings: ReadonlyMap<string, { readonly positions: Int32Array; readonly weights: Float32Array }>
  readonly documents: number
  /** Sorted indexed words, for partial-word matching. */
  readonly words: ReadonlyArray<string>
}

export const buildWordIndex = (texts: ReadonlyArray<SearchText>): WordIndex => {
  // Field texts are split once here and dropped afterwards; descriptions repeat across tools, so each text is split
  // once and shared while building.
  const cache = new Map<string, ReadonlyArray<string>>()
  const words = (parts: ReadonlyArray<string>) => parts.flatMap((text) => fieldWords(text, cache))
  const fields = texts.map((text) => {
    return {
      namespace: words(text.namespace),
      name: words(text.name),
      description: words(text.description),
      parameters: words(text.parameters),
      namespaceDescription: words(text.namespaceDescription),
    }
  })
  const average = (field: SearchField) => fields.reduce((sum, entry) => sum + entry[field].length, 0) / texts.length || 1
  const averageLength = {
    name: average("name"),
    namespace: average("namespace"),
    description: average("description"),
    namespaceDescription: average("namespaceDescription"),
    parameters: average("parameters"),
  }
  const building = new Map<string, { positions: Array<number>; weights: Array<number> }>()
  const weights = new Map<string, number>()
  for (const [position, entry] of fields.entries()) {
    weights.clear()
    for (const field of searchFields) {
      const weight =
        fieldWeights[field] /
        (1 - lengthNormalization + (lengthNormalization * entry[field].length) / averageLength[field])
      for (const word of entry[field]) weights.set(word, (weights.get(word) ?? 0) + weight)
    }
    for (const [word, weight] of weights) {
      let posting = building.get(word)
      if (!posting) building.set(word, (posting = { positions: [], weights: [] }))
      posting.positions.push(position)
      posting.weights.push(weight)
    }
  }
  const postings = new Map(
    [...building].map(([word, posting]) => [
      word,
      { positions: Int32Array.from(posting.positions), weights: Float32Array.from(posting.weights) },
    ]),
  )
  return { postings, documents: texts.length, words: [...postings.keys()].sort() }
}

/** Indexed words longer than a 4+ letter query word that start with it. */
const prefixMatches = (words: WordIndex, term: string): Array<readonly [string, number]> => {
  if (term.length < 4) return []
  let low = 0
  let high = words.words.length
  while (low < high) {
    const middle = (low + high) >> 1
    // SAFETY: middle is below high, which is at most the number of words.
    if (words.words[middle]! < term) low = middle + 1
    else high = middle
  }
  const matches: Array<readonly [string, number]> = []
  // SAFETY: the loop condition keeps i below the number of words, here and in its body.
  for (let i = low; i < words.words.length && words.words[i]!.startsWith(term); i++)
    // SAFETY: as in the loop condition.
    if (words.words[i] !== term) matches.push([words.words[i]!, prefixWeight])
  return matches
}

export const rank = <Entry extends SearchEntry>(
  entries: ReadonlyArray<Entry>,
  query: string,
  index: ReadonlyArray<Entry>,
  wordIndex: () => WordIndex,
): Array<Entry> => {
  const terms = searchWords(query)
  const words = wordIndex()
  const allowed = new Set(entries.map((entry) => entry.position))
  const scores = new Map<number, number>()
  for (const term of terms) {
    // Each tool counts a query word once, through its best-scoring match.
    const best = new Map<number, number>()
    for (const [word, factor] of [[term, 1] as const, ...prefixMatches(words, term)]) {
      const posting = words.postings.get(word)
      if (!posting) continue
      const idf = Math.log(1 + (words.documents - posting.positions.length + 0.5) / (posting.positions.length + 0.5))
      for (let i = 0; i < posting.positions.length; i++) {
        // SAFETY: the loop condition keeps i below the number of positions.
        const position = posting.positions[i]!
        if (!allowed.has(position)) continue
        // SAFETY: a posting holds one weight for each position.
        const weight = posting.weights[i]!
        const score = (factor * idf * weight * (k1 + 1)) / (weight + k1)
        if (score > (best.get(position) ?? 0)) best.set(position, score)
      }
    }
    for (const [position, score] of best) scores.set(position, (scores.get(position) ?? 0) + score)
  }
  // SAFETY: the word index names only positions of the index that it was built from.
  return [...scores]
    .map(([position, score]) => ({
      entry: index[position]!,
      score: score * (1 + brevityBoost / Math.max(1, index[position]!.nameLength)),
    }))
    .sort(
      (left, right) =>
        right.score - left.score || compareText(left.entry.description.path, right.entry.description.path),
    )
    .map(({ entry }) => entry)
}
