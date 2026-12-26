import { describe, expect, test } from 'bun:test'

import { createRanking, formsOf, MAX_LINE_LENGTH, stem, STRETCH_LINES } from './ranking.js'

/** The ranking of `files` for a question, the way the tool feeds it. */
function ask(question: string, files: Record<string, string>) {
  const ranking = createRanking(question)
  for (const [path, text] of Object.entries(files)) ranking.addText(path, text)
  return { ranking, ranked: ranking.rank(Object.keys(files)) }
}
const order = (question: string, files: Record<string, string>) =>
  ask(question, files).ranked.map(file => file.path)

const FAMILIES = [
  'save saves saved saving',
  'log logs logged logging logger',
  'key keys keyed',
  'fix fixes fixed fixing',
  'try tries tried trying',
  'retry retries retried retrying',
  'copy copies copied copying',
  'render renders rendered rendering renderer renderers',
  'cache caches cached caching',
  'movie movies',
  'cookie cookies',
  'setting settings',
  'embed embeds embedded embedding embeddings',
  'connect connects connected connecting connection connections connector',
  'process processes processed processing processor',
  'series',
]

describe('words of a question', () => {
  test('the forms of a word are one word', () => {
    for (const family of FAMILIES) {
      expect(new Set(family.split(' ').map(stem)).size).toBe(1)
    }
    // Words that only look related, or that end like a form of another word.
    for (const [one, other] of [
      ['string', 'str'], ['speed', 'spe'], ['class', 'clas'], ['setting', 'set'],
      ['reply', 'repl'], ['mode', 'mod'], ['retry', 'retrieve'], ['move', 'movie'],
    ]) {
      expect(stem(one!)).not.toBe(stem(other!))
    }
  })

  test('every form holds one of the texts that are searched for', () => {
    for (const word of FAMILIES.join(' ').split(' ')) {
      expect(formsOf(stem(word)).some(text => word.includes(text))).toBe(true)
    }
  })

  test('they are found inside identifiers, and only where a word starts', () => {
    const finds = (question: string, line: string) =>
      order(question, { a: line, b: 'nothing' }).includes('a')
    for (const line of [
      'shouldRetry(error)', 'MAX_RETRIES = 3', 'retryAfterMs', 'HTTPRetryPolicy',
      'x.retried', 'retry2', '_retry',
    ]) {
      expect(finds('where are retries counted', line)).toBe(true)
    }
    expect(finds('where are retries counted', 'retrieveAll()')).toBe(false)
    expect(finds('log', 'catalog blog')).toBe(false)
    expect(finds('id', 'provider width hidden')).toBe(false)
    expect(finds('id', 'userId')).toBe(true)
    expect(finds('server', 'HTTPServer')).toBe(true)
    expect(finds('http', 'HTTPServer')).toBe(true)
    expect(finds('429', 'status === 429')).toBe(true)
    expect(finds('429', 'port 14290')).toBe(false)
  })

  test('questions in other languages and scripts', () => {
    const files = {
      'fr.ts': '// les paramètres sont enregistrés ici',
      'ru.ts': '// настройки сохраняются здесь',
      'ar.ts': '// حفظ الإعدادات هنا',
      'zh.ts': '// 这里保存用户设置',
      'none.ts': 'export const x = 1',
    }
    expect(order('où les paramètres sont-ils enregistrés', files)[0]).toBe('fr.ts')
    expect(order('ГДЕ СОХРАНЯЮТСЯ НАСТРОЙКИ', files)[0]).toBe('ru.ts')
    expect(order('أين يتم حفظ الإعدادات', files)[0]).toBe('ar.ts')
    expect(order('用户设置在哪里保存', files)[0]).toBe('zh.ts')
  })

  test('small words count only when there is nothing else', () => {
    const files = { 'which.ts': 'export function which() {}', 'b.ts': 'where is the thing' }
    expect(order('which', files)).toEqual(['which.ts'])
    expect(createRanking('where is the retry').needles).toEqual(['retry', 'retri'])
  })

  test('questions without a word, and very long ones', () => {
    for (const question of ['', '   ', '?!…', '***', 'a']) {
      const { ranking, ranked } = ask(question, { a: 'a ? ! *' })
      expect(ranking.needles).toEqual([])
      expect(ranked).toEqual([])
    }
    const long = Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ')
    expect(createRanking(`${'x'.repeat(5000)} ${long}`).needles.length).toBeLessThan(200)
  })
})

describe('order of the files', () => {
  test('a rare word says more than a common one', () => {
    const common = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`src/m${i}.ts`, 'model model model\n'.repeat(5)]),
    )
    expect(
      order('which model gets the watermark', { ...common, 'src/z.ts': 'the watermark' })[0],
    ).toBe('src/z.ts')
  })

  test('words close together beat the same words scattered', () => {
    const gap = '\n'.repeat(STRETCH_LINES * 2)
    expect(
      order('session expiry date', {
        'src/a.ts': `session${gap}expiry${gap}date`,
        'src/b.ts': `${gap}\nsession\nexpiry\ndate`,
      })[0],
    ).toBe('src/b.ts')
  })

  test('the file that defines a named symbol comes first', () => {
    const calls = 'await withRetry(() => send())\n'.repeat(20)
    const defines = (line: string) => {
      const { ranked } = ask('what does withRetry do', { 'src/calls.ts': calls, 'src/z.ts': `\n${line}` })
      return ranked[0]!.path === 'src/z.ts' ? ranked[0]!.definition : undefined
    }
    for (const line of [
      'export async function withRetry(run) {', 'def withRetry(run):', 'const withRetry = run => {}',
      'func (c *Client) withRetry(run func()) {', 'pub(crate) fn withRetry() {', 'export class withRetry {',
    ]) {
      expect(defines(line)).toEqual({ symbol: 'withRetry', line: 2 })
    }
    expect(defines('  let withRetry;')).toBeUndefined()
    expect(defines('function withRetryLimit() {}')).toBeUndefined()
  })

  test('tests and documents come after the code, unless the question asks for them', () => {
    const files = {
      'docs/upload.md': 'Upload: resume an upload. Upload upload.',
      'src/upload.ts': 'function resumeUpload() {}',
      'test/upload.test.ts': 'resume upload\n'.repeat(9),
    }
    expect(order('how does an upload resume', files)[0]).toBe('src/upload.ts')
    expect(order('where are the tests for upload resume', files)[0]).toBe('test/upload.test.ts')
    expect(order('which docs explain upload', files)[0]).toBe('docs/upload.md')
    // "latest" and "contest" are not tests.
    expect(order('latest price', { 'src/Latest.java': 'latest price', 'src/a.java': 'price' })[0]).toBe('src/Latest.java')
  })

  test('the name of a file and of its folder count', () => {
    const files = { 'src/mcp/client.ts': 'connect()', 'src/lsp/client.ts': 'connect()', 'lib/x.ts': 'connect()' }
    expect(order('mcp client connect', files)[0]).toBe('src/mcp/client.ts')
    // Named by nothing but its path, it is still an answer.
    const { ranked } = ask('dockerfile', { Dockerfile: 'FROM scratch', 'a.ts': 'x' })
    expect(ranked).toMatchObject([{ path: 'Dockerfile', words: ['dockerfile'] }])
    expect(ranked[0]!.line).toBeUndefined()
  })

  test('it does not depend on the order the files arrive in', () => {
    const words = ['retry', 'limit', 'error', 'model', 'stream', 'x', 'y', 'z']
    let seed = 7
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    const files = Array.from({ length: 60 }, (_, i) => {
      const lines = Array.from({ length: 80 }, () => words[next(words.length)]!)
      return [`src/${i % 7}/f${i}.ts`, lines.join('\n')] as const
    })
    const question = 'retry limit of a model stream error'
    const straight = ask(question, Object.fromEntries(files)).ranked
    const reversed = ask(question, Object.fromEntries([...files].reverse())).ranked
    expect(reversed).toEqual(straight)
    expect(straight.length).toBeGreaterThan(20)
  })

  test('only the files asked about are ranked, whatever was searched', () => {
    const ranking = createRanking('secret token')
    ranking.addText('private/keys.ts', 'secret token')
    ranking.addText('src/a.ts', 'token')
    expect(ranking.rank(['src/a.ts']).map(file => file.path)).toEqual(['src/a.ts'])
    expect(ranking.has('private/keys.ts')).toBe(true)
  })
})

describe('the quote', () => {
  const imports = Array.from({ length: 30 }, (_, i) => `import { retry${i} } from './retry'`).join('\n')

  test('shows the code the question is about, not the imports', () => {
    const text = `${imports}\n${'\n'.repeat(40)}/** Waits before the next retry after a lost connection. */\nfunction backoff(attempt) {\n  return 2 ** attempt\n}\n`
    const { ranking, ranked } = ask('how long is the wait before a retry after a connection is lost', { 'src/a.ts': text })
    const quote = ranking.excerpt(ranked[0]!, text, 540)!
    expect(quote.text).toStartWith('/** Waits before the next retry after a lost connection. */ function backoff(attempt)')
    expect(text.split('\n')[quote.line - 1]).toStartWith('/** Waits')
  })

  test('starts at the definition of a named symbol', () => {
    const text = `${imports}\nretry()\nretry()\nexport function retry() {\r\n  return 1\r\n}\n`
    const { ranking, ranked } = ask('retry', { 'src/a.ts': text })
    expect(ranking.excerpt(ranked[0]!, text, 540)).toEqual({ line: 33, text: 'export function retry() { return 1 }' })
  })

  test('keeps to its length, also on one endless line', () => {
    const text = `${'retry '.repeat(2000)}\n`
    const { ranking, ranked } = ask('retry', { 'a.min.txt': text })
    expect(ranking.excerpt(ranked[0]!, text, 540)!.text.length).toBeLessThanOrEqual(540)
    // Past the length ripgrep prints, a line does not count.
    expect(order('retry', { a: `${'x '.repeat(MAX_LINE_LENGTH)}retry` })).toEqual([])
  })
})
