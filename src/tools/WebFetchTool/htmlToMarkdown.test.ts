import { describe, expect, test } from 'bun:test'
import TurndownService from 'turndown'
import {
  createHtmlToMarkdown,
  isExecutableScriptType,
  MIN_MARKDOWN_WITHOUT_CODE,
} from './htmlToMarkdown.js'

/** Today's conversion: a Turndown service with default options. */
const plain = (html: string) => new TurndownService().turndown(html)
const convert = createHtmlToMarkdown(() => new TurndownService())

/** The same HTML with the bodies of its JavaScript and CSS elements emptied. */
function emptyCode(html: string): string {
  return html
    .replace(/<style\b([^>]*)>[\s\S]*?<\/style\s*>/gi, '<style$1></style>')
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi, (whole, attrs: string) => {
      const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? null
      return isExecutableScriptType(type) ? `<script${attrs}></script>` : whole
    })
}

/** The characters that are not whitespace, in order. */
const ink = (markdown: string) => markdown.replace(/\s+/g, '')

const ARTICLE = Array.from(
  { length: 15 },
  (_, i) =>
    `<p>Paragraph ${i} explains how the plugin marketplace caches its sources between sessions.</p>`,
).join('')

const CODE_PAGE =
  '<html><head><title>Docs</title><style>.a{color:red}</style>' +
  '<script>window.dataLayer=[];function gtag(){dataLayer.push(arguments)}</script></head>' +
  `<body><h1>Marketplace</h1>${ARTICLE}` +
  '<script type="module">import {hydrate} from "/app.js";hydrate()</script>' +
  '<script type="text/javascript; charset=utf-8">console.log("loaded")</script>' +
  '<SCRIPT TYPE="TEXT/JAVASCRIPT">legacyInit()</SCRIPT></body></html>'

describe('isExecutableScriptType', () => {
  test('code a browser runs', () => {
    for (const type of [
      null,
      '',
      '  ',
      'text/javascript',
      'TEXT/JavaScript',
      'application/javascript; charset=utf-8',
      'text/javascript1.5',
      'application/x-javascript',
      'module',
      ' Module ',
    ]) {
      expect(isExecutableScriptType(type)).toBe(true)
    }
  })

  test('data blocks', () => {
    for (const type of [
      'application/json',
      'application/ld+json',
      'importmap',
      'speculationrules',
      'text/template',
      'text/x-handlebars-template',
      'text/plain',
    ]) {
      expect(isExecutableScriptType(type)).toBe(false)
    }
  })
})

describe('createHtmlToMarkdown', () => {
  test('drops inline JavaScript and CSS and keeps all page text', () => {
    const markdown = convert(CODE_PAGE)
    for (const code of ['color:red', 'dataLayer', 'hydrate', 'console.log', 'legacyInit']) {
      expect(markdown).not.toContain(code)
    }
    expect(markdown).toContain('Marketplace')
    for (let i = 0; i < 15; i++) {
      expect(markdown).toContain(`Paragraph ${i} explains`)
    }
    // Nothing else changes: today's output once the code bodies are emptied.
    expect(ink(markdown)).toBe(ink(plain(emptyCode(CODE_PAGE))))
    expect(markdown.length).toBeLessThan(plain(CODE_PAGE).length)
  })

  test('keeps data blocks and noscript', () => {
    const html =
      `<body>${ARTICLE}` +
      '<script type="application/ld+json">{"articleBody":"Steps to add a marketplace"}</script>' +
      '<script type="application/json" id="files">{"files":["README"]}</script>' +
      '<noscript>Enable JavaScript to see the comments</noscript>' +
      '<script>track("view")</script></body>'
    const markdown = convert(html)
    expect(markdown).toContain('Steps to add a marketplace')
    expect(markdown).toContain('"files"')
    expect(markdown).toContain('Enable JavaScript to see the comments')
    expect(markdown).not.toContain('track(')
    expect(ink(markdown)).toBe(ink(plain(emptyCode(html))))
  })

  test('drops style and script inside SVG', () => {
    const html =
      `<body>${ARTICLE}<svg><style>.bar{fill:red}</style>` +
      '<script>animateBars()</script><text>Downloads per week</text></svg></body>'
    const markdown = convert(html)
    expect(markdown).not.toContain('fill:red')
    expect(markdown).not.toContain('animateBars')
    expect(markdown).toContain('Downloads per week')
  })

  test('converts a page without inline code or tables exactly as before', () => {
    const pages = [
      '',
      '<h1>Title</h1><ul><li>One</li><li>Two</li></ul><p>See <a href="/docs">the docs</a>.</p>' +
        '<pre><code>npm install\nnpm test</code></pre><blockquote>Quoted</blockquote>' +
        '<img src="/logo.png" alt="Logo">',
      `<head><script src="/app.js"></script><script async src="/ga.js"> </script></head><body>${ARTICLE}</body>`,
      '<body><p>Short page.</p><script src="/app.js"></script></body>',
      '<body><p>Data only.</p><script type="application/json">{"a":1}</script></body>',
      '<body><style></style><p>Empty style.</p></body>',
    ]
    for (const html of pages) {
      expect(convert(html)).toBe(plain(html))
    }
  })

  test('a page that keeps almost nothing without its code keeps its code', () => {
    const shell =
      '<html><body><div id="root"></div>' +
      '<script>window.__DATA__={"title":"Release notes","items":["Faster search"]}</script></body></html>'
    expect(convert(shell)).toBe(plain(shell))
    expect(convert(shell)).toContain('Release notes')

    const small = '<body><p>Short page.</p><script>gtag("config", "G-1")</script></body>'
    expect(convert(small)).toBe(plain(small))
  })

  test('the fallback starts exactly at MIN_MARKDOWN_WITHOUT_CODE', () => {
    const page = (words: number) =>
      `<body><p>${'word '.repeat(words)}</p><script>secretInit()</script></body>`
    // Each "word " adds five characters; the last space is trimmed.
    const below = MIN_MARKDOWN_WITHOUT_CODE / 5
    expect(plain(emptyCode(page(below))).length).toBe(MIN_MARKDOWN_WITHOUT_CODE - 1)
    expect(convert(page(below))).toContain('secretInit')
    expect(convert(page(below + 1))).not.toContain('secretInit')
  })

  test('empty script tags do not count as removed code', () => {
    let made = 0
    const counted = createHtmlToMarkdown(() => {
      made++
      return new TurndownService()
    })
    counted('<body><p>Short page.</p><script src="/app.js"></script><script> </script></body>')
    expect(made).toBe(1)
    counted('<body><p>Short page.</p><script>gtag("config", "G-1")</script></body>')
    expect(made).toBe(2)
  })

  test('one converter handles any sequence of pages', () => {
    const shell = '<body><div id="app"></div><script>boot({"page":"home"})</script></body>'
    const expected = [plain(shell), createHtmlToMarkdown(() => new TurndownService())(CODE_PAGE)]
    expect([convert(shell), convert(CODE_PAGE), convert(shell), convert(CODE_PAGE)]).toEqual([
      ...expected,
      ...expected,
    ])
  })
})

describe('table rows', () => {
  /** The text without whitespace and pipes: what must survive any table format. */
  const words = (markdown: string) => markdown.replace(/\\\||\||\s+/g, '')

  const SIMPLE =
    '<table><tr><th>Model</th><th>Free</th><th>Pro</th></tr>' +
    '<tr><td>Carbon</td><td></td><td>yes</td></tr><tr><td>Neon</td><td>no</td><td>yes</td></tr></table>'
  const SECTIONS =
    '<p>Limits:</p><table><thead><tr><th>Tier</th><th>RPM</th></tr></thead>' +
    '<tbody><tr><td>Free</td><td>10</td></tr><tr><td>Paid</td><td>1,000</td></tr></tbody></table><p>After.</p>'
  const INLINE =
    '<table><tr><td><p>Value</p></td><td><a href="https://x.dev/a">Docs</a></td>' +
    '<td><code>a|b</code></td><td><strong>bold</strong> text</td></tr></table>'
  const MULTILINE =
    '<table><tr><td>line one<br>line two</td><td>x</td></tr>' +
    '<tr><td><pre><code>npm i\nnpm t</code></pre></td><td>y</td></tr>' +
    '<tr><td><p>One.</p><p>Two.</p></td><td>z</td></tr></table>'
  const DATA_IN_ROW =
    '<table><tr><td>a</td><script type="application/json">{"k":"kept"}</script><td>b</td></tr></table>'
  const MIXED =
    '<table><tr><td>simple</td><td>row</td></tr><tr><td>multi<br>line</td><td>row</td></tr>' +
    '<tr><td>back</td><td>to rows</td></tr></table>'
  const NESTED = '<table><tr><td><table><tr><td>inner</td></tr></table></td><td>outer</td></tr></table>'

  test('puts each row on one line and keeps empty cells in place', () => {
    expect(convert(SIMPLE)).toBe('| Model | Free | Pro |\n| Carbon |  | yes |\n| Neon | no | yes |')
  })

  test('keeps the header apart from the body and the text around the table', () => {
    expect(convert(SECTIONS)).toBe('Limits:\n\n| Tier | RPM |\n\n| Free | 10 |\n| Paid | 1,000 |\n\nAfter.')
  })

  test('keeps links, code and emphasis in a cell and escapes its pipes', () => {
    expect(convert(INLINE)).toBe('| Value | [Docs](https://x.dev/a) | `a\\|b` | **bold** text |')
  })

  test('a row that does not fit on one line keeps the output of today', () => {
    expect(convert(MULTILINE)).toBe(plain(MULTILINE))
    expect(convert(DATA_IN_ROW)).toBe(plain(DATA_IN_ROW))
    expect(convert(MIXED)).toBe('| simple | row |\n\nmulti  \nline\n\nrow\n\n| back | to rows |')
  })

  test('a cell that holds a table keeps its row as before', () => {
    expect(convert(NESTED)).toBe('| inner |\n\nouter')
  })

  test('no text is lost or reordered', () => {
    for (const html of [SIMPLE, SECTIONS, INLINE, MULTILINE, DATA_IN_ROW, MIXED, NESTED]) {
      expect(words(convert(html))).toBe(words(plain(html)))
    }
  })

  test('a page that keeps its code keeps table rows too', () => {
    const shell =
      '<body><table><tr><td>Plan</td><td>Price</td></tr></table>' +
      '<script>window.state={"plans":["Pro"]}</script></body>'
    const markdown = convert(shell)
    expect(markdown).toContain('| Plan | Price |')
    expect(markdown).toContain('"plans"')
  })
})
