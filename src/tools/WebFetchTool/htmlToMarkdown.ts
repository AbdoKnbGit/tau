/**
 * HTML to Markdown for WebFetch: without the page's code, with table rows.
 *
 * Turndown keeps the text of every element it has no rule for, so the bodies
 * of inline <script> and <style> elements reached the side model as if they
 * were page text. On a sample of real pages that was about half of the
 * Markdown, and on some pages it filled most of what the side model was sent.
 *
 * Only code goes. Data blocks (JSON, JSON-LD, templates) stay, because GitHub
 * keeps part of a page's content only there. <noscript> stays: it is what the
 * page shows a client that runs no scripts, which WebFetch is. A page left
 * with under MIN_MARKDOWN_WITHOUT_CODE characters once its code is gone keeps
 * its code, so a page rendered from data inside its scripts keeps that data.
 *
 * Turndown also makes every table cell its own paragraph and drops empty
 * cells, so a value after an empty cell reads as the previous column's. Each
 * row whose cells fit on one line becomes `| a |  | c |`; any other row keeps
 * Turndown's output.
 *
 * Leaf module (no imports) so bun tests run it directly.
 */

/** The JavaScript MIME type essences of the HTML standard. */
const JAVASCRIPT_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
])

/** Below this, a page's Markdown without its code is converted again with it. */
export const MIN_MARKDOWN_WITHOUT_CODE = 1_000

const TEXT_NODE = 3
const COMMENT_NODE = 8

/** The DOM surface Turndown hands to rules (domino in Node). */
type DomNode = {
  nodeName: string
  nodeType: number
  textContent: string | null
  childNodes: ArrayLike<DomNode>
  getAttribute(name: string): string | null
  getElementsByTagName(name: string): ArrayLike<unknown>
}

type Rule = {
  filter: string | string[]
  replacement(content: string, node: DomNode): string
}

/** The part of a Turndown service used here. */
export type MarkdownConverter = {
  turndown(html: string): string
  remove(filter: (node: DomNode) => boolean): unknown
  addRule(key: string, rule: Rule): unknown
}

/**
 * Whether a <script> with this type attribute holds code a browser runs (no
 * type, an empty one, a JavaScript type or module) rather than data.
 */
export function isExecutableScriptType(type: string | null): boolean {
  if (type === null) return true
  const essence = type.split(';')[0]!.trim().toLowerCase()
  return essence === '' || essence === 'module' || JAVASCRIPT_TYPES.has(essence)
}

function isCode(node: DomNode): boolean {
  const name = node.nodeName.toUpperCase()
  if (name === 'STYLE') return true
  return name === 'SCRIPT' && isExecutableScriptType(node.getAttribute('type'))
}

/**
 * The row as `| a | b |`, or null when it doesn't fit one line: a cell with
 * several lines or a nested table, or anything in the row besides its cells.
 */
function rowLine(row: DomNode, cellText: WeakMap<DomNode, string>): string | null {
  const cells: string[] = []
  for (const child of Array.from(row.childNodes)) {
    const name = child.nodeName.toUpperCase()
    if (name === 'TD' || name === 'TH') {
      const text = cellText.get(child)
      if (text === undefined || text.includes('\n')) return null
      if (child.getElementsByTagName('table').length > 0) return null
      cells.push(text.replace(/\|/g, '\\|'))
    } else if (child.nodeType === TEXT_NODE) {
      if (child.textContent?.trim()) return null
    } else if (child.nodeType !== COMMENT_NODE) {
      return null
    }
  }
  return cells.length > 0 ? `| ${cells.join(' | ')} |` : null
}

/**
 * Cells convert as before and their text is kept; each row then decides from
 * its cells. Turndown converts a row's cells before the row.
 */
function addTableRows(service: MarkdownConverter): MarkdownConverter {
  const cellText = new WeakMap<DomNode, string>()
  service.addRule('webFetchTableCell', {
    filter: ['td', 'th'],
    replacement(content, node) {
      cellText.set(node, content.trim())
      return `\n\n${content}\n\n`
    },
  })
  service.addRule('webFetchTableRow', {
    filter: 'tr',
    replacement(content, node) {
      const line = rowLine(node, cellText)
      return line === null ? `\n\n${content}\n\n` : `\n${line}\n`
    },
  })
  return service
}

/**
 * Converts HTML to Markdown without inline JavaScript and CSS, with table
 * rows on one line. `create` makes a Turndown service with default options;
 * the second one, for pages that keep almost nothing without their code, is
 * made on first use.
 */
export function createHtmlToMarkdown(
  create: () => MarkdownConverter,
): (html: string) => string {
  // Set while one conversion runs. Turndown also hands empty elements such as
  // <script src> to the filter; removing those changes nothing, so they don't
  // count.
  let removedCode = false
  const withoutCode = addTableRows(create())
  withoutCode.remove(node => {
    if (!isCode(node)) return false
    if (node.textContent?.trim()) removedCode = true
    return true
  })
  let withCode: MarkdownConverter | undefined
  return html => {
    removedCode = false
    const markdown = withoutCode.turndown(html)
    if (!removedCode || markdown.length >= MIN_MARKDOWN_WITHOUT_CODE) {
      return markdown
    }
    withCode ??= addTableRows(create())
    return withCode.turndown(html)
  }
}
