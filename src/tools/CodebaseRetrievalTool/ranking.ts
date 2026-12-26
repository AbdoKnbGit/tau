/**
 * Which files answer a plain-language question, judged from the lines that
 * mention its words. No index and no model: the caller searches the files for
 * `needles`, hands over every line found, and asks for the ranking.
 *
 * Words are compared the way code writes them: `withRetry` holds "with" and
 * "retry", and "retry", "retries" and "retried" are one word. A file is as
 * good as its best stretch of lines, where a rare word says more than a common
 * one (BM25). Its name, further good stretches, and defining a symbol the
 * question names add to that. Tests and documents come after the code they are
 * about, unless the question asks for them.
 */

/** Lines are judged in stretches of this many. */
export const STRETCH_LINES = 24

/** Characters of a line that count; ripgrep prints no more of it either. */
export const MAX_LINE_LENGTH = 400

export type RankedFile = {
  /** As given to `rank`. */
  path: string
  score: number
  /** First line of its best stretch, from 1. Absent when only its name matched. */
  line?: number
  /** The symbol the question names that this file defines, and where. */
  definition?: { symbol: string; line: number }
  /** The question's words found there or in the file name, the rarest first. */
  words: string[]
}

// Words that say nothing about code. Kept when a question holds nothing else.
const STOP_WORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has ' +
    'have how if in into instead is it its more most no not of on only or our ' +
    'out over own so than that the their them then there these they this those ' +
    'to too under up use used uses was we were what when where which while who ' +
    'why will with would you your each every any all also after before again ' +
    'now one two new via per same'
  ).split(' '),
)

const IDENTIFIER = /[\p{L}\p{M}\p{N}_]+/gu
// The words an identifier is made of: withRetry, HTTPServer, utf8, snake_case.
const PART =
  /\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?[\p{Ll}\p{M}]+|\p{Lu}+|[\p{L}\p{M}]+|\p{N}+/gu
// Scripts written without spaces: any two characters in a row count as a word.
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

const MAX_TERMS = 40
const MAX_WORD_LENGTH = 100
const MAX_SYMBOLS = 10

// BM25's saturation: the tenth mention of a word adds little.
const SATURATION = 1.2
/** Stretches that compete for the ranking. */
const CANDIDATES = 250
const MORE_STRETCHES_WEIGHT = 0.3
const NAME_WEIGHT = 1
const DEFINITION_WEIGHT = 1.5
const TEST_FACTOR = 0.35
const DOCUMENT_FACTOR = 0.5

const TEST_PATH =
  /(^|\/)(tests?|__tests__|testing|specs?|examples?|fixtures?|benchmarks?|legacy|compat|vendor)(\/|$)|\.(test|spec)\.|_(test|spec)\.|(^|\/)test_|\.d\.ts$/i
const TEST_CLASS_PATH = /Tests?\.(java|kt|cs|swift|php|scala)$/
const TEST_QUESTION =
  /\b(tests?|tested|testing|specs?|examples?|fixtures?|benchmarks?|legacy|compat|vendor(ed)?)\b/i
const DOCUMENT_PATH =
  /\.(md|mdx|txt|rst|adoc|json|ya?ml|toml|lock|csv|svg|xml|html|css|snap)$/i
const DOCUMENT_QUESTION =
  /\b(docs?|documents?|documentation|documented|readme|changelog|markdown|json|ya?ml|toml|csv|svg|xml|html|css|styles?|stylesheets?)\b/i

// Go puts the receiver between `func` and the name. A variable counts only at
// the start of a line: further in, it is a local one.
const DEFINING_WORDS =
  '(?:^|\\s)(?:class|module|defmodule|def|interface|struct|enum|trait|type|' +
  'func|function|object|fn|fun|package|namespace|protocol|record|typedef)' +
  '\\*?\\s+(?:\\([^)]*\\)\\s*)?|' +
  '^(?:(?:export|default|declare|pub|static)\\s+)*(?:const|let|var|val)\\s+'
// CamelCase, camelCase and snake_case words of a question.
const SYMBOL =
  /\b(?:[A-Z][a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*|[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]+|[a-zA-Z]+_[a-zA-Z0-9_]+)\b/g

const INFLECTIONS = ['ings', 'ing', 'ed', 'es', 's']
const DERIVATIONS = ['ization', 'ation', 'ment', 'ion', 'er', 'or']

/** `word` without the first of `endings` it has, if enough of it is left. */
function without(word: string, endings: readonly string[]): string {
  const ending = endings.find(
    end =>
      word.endsWith(end) &&
      word.length - end.length >= 4 &&
      !(end === 's' && word.endsWith('ss')),
  )
  if (!ending) return word
  const root = word.slice(0, -ending.length)
  // stopped -> stop and logging -> log, but not setting -> set.
  return /([bdgkmnprt])\1$/.test(root) && !/^..tt$/.test(root)
    ? root.slice(0, -1)
    : root
}

/**
 * One spelling for the forms of an English word, so that "retries" finds
 * `shouldRetry`, "saved" finds `saveSession` and "rendering" finds `render`.
 */
export function stem(word: string): string {
  if (word.length < 4 || /[^a-z]/.test(word)) return word
  // retries, retried -> retry; cookies, cookie -> cooky
  if (word.length > 4 && /i(e|es|ed)$/.test(word)) {
    return word.replace(/i(e|es|ed)$/, 'y')
  }
  // keys -> key
  if (word.length === 4 && /[^s]s$/.test(word)) return word.slice(0, -1)
  // fixes, fixed, trying -> fix, try; saved, saving -> save
  const short =
    /^(?:(..[wxy])|([^aeiou][aeiouy][^aeiouwxy]))(?:ed|ing|(?<=x)es)$/.exec(word)
  if (short) return short[1] ?? `${short[2]}e`
  // renderers -> renderer -> render -> rend, which is what "render" gives too
  const root = without(without(without(word, INFLECTIONS), DERIVATIONS), ['er'])
  // cache, caching -> cach
  return root.length > 4 && root.endsWith('e') ? root.slice(0, -1) : root
}

/** Every form of a stem holds one of these: retry or retri, save or savi. */
export function formsOf(root: string): string[] {
  return /[ey]$/.test(root) ? [root, `${root.slice(0, -1)}i`] : [root]
}

const NOT_A_WORD = 0
const LOWER = 1
const UPPER = 2
const DIGIT = 3

/** What the character at `i` is to an identifier. */
function kindAt(text: string, i: number): number {
  const code = text.charCodeAt(i)
  if (code >= 97 && code <= 122) return LOWER
  if (code >= 65 && code <= 90) return UPPER
  if (code >= 48 && code <= 57) return DIGIT
  if (!(code > 127)) return NOT_A_WORD
  const char = text[i]!
  if (!/[\p{L}\p{M}]/u.test(char)) return /\p{N}/u.test(char) ? DIGIT : NOT_A_WORD
  return char.toLowerCase() === char ? LOWER : UPPER
}

/**
 * The word that starts at `i` inside an identifier (`withRetry` at 4 is
 * "Retry"), or '' when `i` is not where one starts. Splits like {@link PART}.
 */
function partAt(text: string, i: number): string {
  const kind = kindAt(text, i)
  const before = i > 0 ? kindAt(text, i - 1) : NOT_A_WORD
  let end = i + 1
  if (kind === DIGIT) {
    if (before === DIGIT) return ''
    while (kindAt(text, end) === DIGIT) end++
    return text.slice(i, end)
  }
  if (kind === LOWER) {
    if (before === LOWER || before === UPPER) return ''
  } else if (kind === UPPER) {
    if (before === UPPER && kindAt(text, end) !== LOWER) return ''
    if (kindAt(text, end) === UPPER) {
      // An acronym ends before the capital of the next word: HTTP|Server.
      while (kindAt(text, end) === UPPER && kindAt(text, end + 1) !== LOWER) end++
      return text.slice(i, end)
    }
  } else {
    return ''
  }
  while (kindAt(text, end) === LOWER) end++
  return text.slice(i, end)
}

/** The words of `text` to look for: [how to compare it, how it was written]. */
function wordsOf(text: string): {
  stems: Array<[string, string]>
  identifiers: Array<[string, string]>
} {
  const stems: Array<[string, string]> = []
  const identifiers: Array<[string, string]> = []
  for (const [identifier] of text.matchAll(IDENTIFIER)) {
    if (identifier.length > MAX_WORD_LENGTH) continue
    const parts = identifier.match(PART) ?? []
    for (const part of parts) {
      const word = part.toLowerCase()
      if (UNSPACED.test(word)) {
        const chars = [...word]
        for (let i = 0; i + 1 < chars.length; i++) {
          stems.push([chars[i]! + chars[i + 1]!, chars[i]! + chars[i + 1]!])
        }
      } else if (word.length > 1) {
        stems.push([stem(word), word])
      }
    }
    if (parts.length > 1) identifiers.push([identifier.toLowerCase(), identifier])
  }
  return { stems, identifiers }
}

/** The name a file is known by: its path without the extension. */
function nameOf(path: string): string {
  return path.replace(/([^/])\.[^./]+$/, '$1')
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function createRanking(question: string) {
  const { stems, identifiers } = wordsOf(question)
  const telling = stems.filter(([, word]) => !STOP_WORDS.has(word))
  /** How the question wrote each term; a term is known by its place here. */
  const words: string[] = []
  const stemTerms = new Map<string, number>()
  const identifierTerms = new Map<string, number>()
  for (const [terms, found] of [
    [stemTerms, telling.length > 0 || identifiers.length > 0 ? telling : stems],
    [identifierTerms, identifiers],
  ] as const) {
    for (const [term, word] of found) {
      if (terms.has(term) || words.length === MAX_TERMS) continue
      terms.set(term, words.length)
      words.push(word)
    }
  }
  const termCount = words.length

  // Letters, digits, marks and underscores only, so nothing needs escaping.
  const needles = [
    ...new Set([
      ...Array.from(stemTerms.keys(), formsOf).flat(),
      ...identifierTerms.keys(),
    ]),
  ]
  const needle = new RegExp(
    [...needles].sort((a, b) => b.length - a.length).join('|') || '(?!)',
    'giu',
  )
  const identifierHere = new RegExp(IDENTIFIER.source, 'uy')
  const unspaced = needles.some(text => UNSPACED.test(text))

  const symbols = [...new Set(question.match(SYMBOL) ?? [])]
  // A question that is nothing but a name: `fetch`, `Foo::bar`, `api.send`.
  if (/^[A-Za-z_][\w.:]*$/.test(question.trim())) {
    const name = question.trim().split(/[.:]+/).filter(Boolean).at(-1)
    if (name && !symbols.includes(name)) symbols.push(name)
  }
  symbols.splice(MAX_SYMBOLS)
  const definitionPattern =
    symbols.length > 0
      ? `(?:${DEFINING_WORDS})(?:[A-Za-z_]\\w*(?:\\.|::))*(?:${symbols.join('|')})\\b`
      : undefined
  const definition = definitionPattern && new RegExp(definitionPattern)

  // A few spellings make up most of the words found, so each is worked out once.
  const spellings = new Map<string, number>()
  /** The term a word in a file stands for, or -1. */
  function termOf(part: string): number {
    let term = spellings.get(part)
    if (term === undefined) {
      term = stemTerms.get(stem(part.toLowerCase())) ?? -1
      spellings.set(part, term)
    }
    return term
  }

  /** Calls `visit` with the term of every word of the question in `text`. */
  function eachTerm(text: string, visit: (term: number) => void): void {
    needle.lastIndex = 0
    for (let match; (match = needle.exec(text)); ) {
      const start = match.index
      if (unspaced && UNSPACED.test(match[0])) {
        const term = stemTerms.get(match[0].toLowerCase())
        if (term !== undefined) visit(term)
        needle.lastIndex = start + 1
        continue
      }
      if (
        identifierTerms.size > 0 &&
        (start === 0 || !/[\p{L}\p{M}\p{N}_]/u.test(text[start - 1]!))
      ) {
        identifierHere.lastIndex = start
        const whole = identifierHere.exec(text)
        const named = whole && identifierTerms.get(whole[0].toLowerCase())
        if (typeof named === 'number') visit(named)
      }
      const part = partAt(text, start)
      // Not where a word starts (the "log" of "catalog"): look further on.
      needle.lastIndex = start + Math.max(1, part.length)
      const term = part ? termOf(part) : -1
      if (term >= 0) visit(term)
    }
  }

  // Every stretch of lines with a word of the question: the file it is in,
  // which stretch it is, and how often it holds each term. One flat array
  // instead of an object per stretch, because a common word in a big
  // repository makes hundreds of thousands of them.
  const fileIds = new Map<string, number>()
  const stretchFile: number[] = []
  const stretchIndex: number[] = []
  let counts = new Uint16Array(termCount * 1024)
  let lastPath: string | undefined
  let lastFile = -1
  let lastIndex = -1

  /** Takes in one line of a file. A file's lines come together, in order. */
  function addLine(path: string, line: number, text: string): void {
    if (path !== lastPath) {
      lastPath = path
      lastFile = fileIds.get(path) ?? fileIds.size
      fileIds.set(path, lastFile)
      lastIndex = -1
    }
    const index = Math.floor((line - 1) / STRETCH_LINES)
    eachTerm(text.length > MAX_LINE_LENGTH ? text.slice(0, MAX_LINE_LENGTH) : text, term => {
      if (index !== lastIndex) {
        lastIndex = index
        stretchFile.push(lastFile)
        stretchIndex.push(index)
        if (stretchFile.length * termCount > counts.length) {
          const larger = new Uint16Array(counts.length * 2)
          larger.set(counts)
          counts = larger
        }
      }
      counts[(stretchFile.length - 1) * termCount + term]!++
    })
  }

  const definitions = new Map<string, { symbol: string; line: number }>()

  /** Takes in a line that matches `definitionPattern`; the first one counts. */
  function addDefinition(path: string, line: number, text: string): void {
    if (definitions.has(path)) return
    const symbol = symbols.find(name => new RegExp(`\\b${name}\\b`).test(text))
    if (symbol) definitions.set(path, { symbol, line })
  }

  /** Takes in a whole file: every line a search would have found in it. */
  function addText(path: string, text: string): void {
    text.split('\n').forEach((line, i) => {
      addLine(path, i + 1, line)
      if (definition && definition.test(line)) addDefinition(path, i + 1, line)
    })
  }

  /** How much each term tells: the fewer stretches hold it, the more. */
  let weights = new Float64Array(termCount).fill(1)

  /** The files among `files` that match, the best first. */
  function rank(files: readonly string[]): RankedFile[] {
    if (termCount === 0 || files.length === 0) return []
    const place = new Map<string, number>()
    const names = new Uint8Array(files.length * termCount)
    files.forEach((path, file) => {
      place.set(path, file)
      eachTerm(nameOf(path), term => {
        names[file * termCount + term]!++
      })
    })
    const placeOfFile = Array.from(fileIds.keys(), path => place.get(path) ?? -1)

    const holding = new Float64Array(termCount)
    const hasLines = new Uint8Array(files.length)
    let stretches = 0
    for (let at = 0; at < stretchFile.length; at++) {
      const file = placeOfFile[stretchFile[at]!]!
      if (file < 0) continue
      stretches++
      hasLines[file] = 1
      for (let term = 0; term < termCount; term++) {
        if (counts[at * termCount + term]) holding[term]!++
      }
    }
    // Stretches without any of the words are never seen, so their number is
    // an estimate.
    const total = Math.max(stretches * 1.5, files.length * 8)
    weights = holding.map(n => Math.log(1 + (total - n + 0.5) / (n + 0.5)))

    type Stretch = { file: number; index: number; at: number; score: number }
    let best: Stretch[] = []
    let least = 0
    const keepBest = () => {
      best.sort(
        (a, b) =>
          b.score - a.score || byText(files[a.file]!, files[b.file]!) || a.index - b.index,
      )
      best = best.slice(0, CANDIDATES)
      if (best.length === CANDIDATES) least = best.at(-1)!.score
    }
    const consider = (file: number, index: number, at: number) => {
      let score = 0
      for (let term = 0; term < termCount; term++) {
        const times =
          (at < 0 ? 0 : counts[at * termCount + term]!) + names[file * termCount + term]!
        if (times) score += (weights[term]! * times * (SATURATION + 1)) / (times + SATURATION)
      }
      if (score === 0 || score < least) return
      best.push({ file, index, at, score })
      if (best.length === CANDIDATES * 8) keepBest()
    }
    for (let at = 0; at < stretchFile.length; at++) {
      const file = placeOfFile[stretchFile[at]!]!
      if (file >= 0) consider(file, stretchIndex[at]!, at)
    }
    // Files that only match by name.
    for (let file = 0; file < files.length; file++) {
      if (!hasLines[file]) consider(file, -1, -1)
    }
    keepBest()

    const found = new Map<number, { best?: Stretch; sum: number }>()
    for (const stretch of best) {
      const file = found.get(stretch.file)
      if (file) file.sum += stretch.score
      else found.set(stretch.file, { best: stretch, sum: stretch.score })
    }
    for (const path of definitions.keys()) {
      const file = place.get(path)
      if (file !== undefined && !found.has(file)) found.set(file, { sum: 0 })
    }
    if (found.size === 0) return []

    const bestScore = best[0]?.score ?? 1
    const bestSum = Math.max(...Array.from(found.values(), file => file.sum)) || 1
    const allWeights = weights.reduce((sum, weight) => sum + weight, 0)
    const asksForTests = TEST_QUESTION.test(question)
    const asksForDocuments = DOCUMENT_QUESTION.test(question)
    return Array.from(found, ([file, { best: stretch, sum }]): RankedFile => {
      const path = files[file]!
      const definition = definitions.get(path)
      const inName = new Set<number>()
      eachTerm(nameOf(path).split('/').slice(-2).join('/'), term => inName.add(term))
      let named = 0
      for (const term of inName) named += weights[term]!
      let score =
        (stretch?.score ?? 0) / bestScore +
        (MORE_STRETCHES_WEIGHT * sum) / bestSum +
        (NAME_WEIGHT * named) / allWeights +
        (definition ? DEFINITION_WEIGHT : 0)
      if (TEST_PATH.test(path) || TEST_CLASS_PATH.test(path)) {
        if (!asksForTests) score *= TEST_FACTOR
      } else if (DOCUMENT_PATH.test(path) && !asksForDocuments) {
        score *= DOCUMENT_FACTOR
      }
      const present = Array.from(words.keys()).filter(
        term =>
          names[file * termCount + term] ||
          (stretch && stretch.at >= 0 && counts[stretch.at * termCount + term]),
      )
      return {
        path,
        score,
        ...(stretch && stretch.index >= 0 && { line: stretch.index * STRETCH_LINES + 1 }),
        ...(definition && { definition }),
        words: present.sort((a, b) => weights[b]! - weights[a]! || a - b).map(term => words[term]!),
      }
    }).sort((a, b) => b.score - a.score || byText(a.path, b.path))
  }

  /**
   * The part of a file worth quoting, at most `length` characters with white
   * space collapsed: from its definition, else from the line of its best
   * stretch after which the most of the question follows.
   */
  function excerpt(
    file: RankedFile,
    text: string,
    length: number,
  ): { line: number; text: string } | undefined {
    const from = file.definition?.line ?? file.line
    if (from === undefined) return undefined
    const lines = text
      .split('\n', from - 1 + STRETCH_LINES + length)
      .slice(from - 1)
      .map(line => line.replace(/\s+/g, ' ').trim())
    let start = 0
    if (!file.definition) {
      const terms = lines.slice(0, STRETCH_LINES * 2).map(line => {
        const found = new Set<number>()
        eachTerm(line.slice(0, MAX_LINE_LENGTH), term => found.add(term))
        return found
      })
      let most = 0
      for (let first = 0; first < STRETCH_LINES && first < lines.length; first++) {
        const seen = new Set<number>()
        let size = 0
        for (let i = first; i < terms.length && size < length; i++) {
          for (const term of terms[i]!) seen.add(term)
          size += lines[i]!.length + 1
        }
        let worth = 0
        for (const term of seen) worth += weights[term]!
        // On a tie the later line: it is the one the words start on. The sums
        // differ in their last digits with the order of the words.
        if (worth > 0 && worth > most - 1e-9) {
          most = worth
          start = first
        }
      }
    }
    const quote = lines.slice(start).filter(Boolean).join(' ').slice(0, length).trim()
    return quote ? { line: from + start, text: quote } : undefined
  }

  return {
    /** Literal texts to search for, any case; none when there is nothing to look for. */
    needles,
    /** Case-sensitive regular expression for the lines that define a symbol the question names. */
    definitionPattern,
    addLine,
    addDefinition,
    addText,
    /** Whether any line of this file was taken in. */
    has: (path: string) => fileIds.has(path),
    rank,
    excerpt,
  }
}
