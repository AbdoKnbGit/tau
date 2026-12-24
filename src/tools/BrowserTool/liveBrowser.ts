/**
 * For live tests of the Browser tool: small local pages, a hidden browser with a
 * profile of its own, and every call made and answered the way a model has it.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'

import { getBrowserSession } from '../../services/browser/browserSession.js'
import { findBrowserExecutable } from '../../services/browser/chromeLauncher.js'
import { BrowserTool } from './BrowserTool.js'

export const page = (title: string, body: string, script = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>*{box-sizing:border-box}body{margin:0;font:16px sans-serif}button,a{display:inline-block;margin:6px}</style></head><body>${body}<script>${script}</script></body></html>`

/** Answers with these pages, unless an address is answered in a way of its own. */
export const serving = (pages: Record<string, string>, own: (path: string, response: ServerResponse) => boolean = () => false) =>
  (path: string, response: ServerResponse): void => {
    if (own(path, response)) return
    response.writeHead(pages[path] ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(pages[path] ?? 'Not found')
  }

export type Result = { ok: boolean; text: string }
let calls = 0
/** Calls with the same `reply` are those of one answer of a model: all were written before the first was done. */
export async function act(input: Record<string, unknown>, agentId?: string, reply?: unknown[]): Promise<Result> {
  const toolUseId = reply && `call-${++calls}`
  const parent = reply && { message: { content: [{ type: 'tool_use', id: toolUseId, name: BrowserTool.name, input }] } }
  const { data } = await BrowserTool.call(input as never, { abortController: new AbortController(), agentId, messages: reply, toolUseId } as never, undefined as never, parent as never)
  const { content } = BrowserTool.mapToolResultToToolResultBlockParam(data, 'x')
  const text = typeof content === 'string' ? content : content!.map(part => (part.type === 'text' ? part.text : '')).join('\n')
  return { ok: data.ok, text }
}
export const value = async (js: string) => {
  const { value: json, error } = await getBrowserSession().evalJs(js)
  assert.ok(json !== undefined, error)
  return JSON.parse(json) as never
}
/** Below the tool: what only a browser command can do. */
export const browser = () => getBrowserSession() as unknown as {
  activeTargetId: string
  requireClient(): { send<T = { windowId?: number }>(method: string, params: object, page?: string): Promise<T>; on(event: string, heard: () => void): void; ws: { terminate(): void } }
  getActiveSession(): Promise<string>
}
/** Where these spots of the window are in a picture that is taken now. */
export async function inPicture(spots: [number, number][]): Promise<{ x: number; y: number }[]> {
  const shot = await act({ action: 'screenshot' }), [, wide, own] = /count its pixels \((\d+)x\d+, for a window of (\d+)x/.exec(shot.text) ?? assert.fail(shot.text)
  return spots.map(([x, y]) => ({ x: Math.round(x * Number(wide) / Number(own)), y: Math.round(y * Number(wide) / Number(own)) }))
}
/** The number of the first listed element with these words. */
export function refOf(result: Result, words: string): number {
  const line = result.text.split('\n').find(row => /^@\d/.test(row) && row.includes(words))
  assert.ok(line, `"${words}" is not listed in:\n${result.text.slice(0, 900)}`)
  return Number(/^@(\d+)/.exec(line)![1])
}
/** The box around everything in a picture that has such a colour. */
export async function boxOf(base64: string, isIt: (red: number, green: number, blue: number) => boolean) {
  const { data, info } = await sharp(Buffer.from(base64, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  let count = 0, left = Infinity, top = Infinity, right = 0, bottom = 0
  for (let i = 0; i < info.width * info.height; i++) {
    if (!isIt(data[i * 3]!, data[i * 3 + 1]!, data[i * 3 + 2]!)) continue
    const x = i % info.width, y = Math.floor(i / info.width)
    count++; left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1)
  }
  return { count, left, top, right, bottom }
}
/** The middle of the red or blue square in a new screenshot, in that picture's own pixels. */
export async function seenAt(color: 'red' | 'blue', of: { full?: boolean; ref?: number } = {}): Promise<{ x: number; y: number }> {
  const { base64 } = await getBrowserSession().screenshot(of)
  const { count, left, top, right, bottom } = await boxOf(base64!, (red, green, blue) => (color === 'red' ? red : blue) > 170 && green < 90 && (color === 'red' ? blue : red) < 90)
  assert.ok(count > 20, `the ${color} square is in the picture`)
  return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) }
}

let passed = 0
export async function check(name: string, run: () => Promise<void>): Promise<void> {
  const start = Date.now()
  await run()
  passed++
  console.log(`  ok  ${name} (${Date.now() - start} ms)`)
}

interface Live {
  base: string
  /** An empty folder that is removed at the end. */
  folder: string
  /** What the browser was opened with: its elements have the first numbers of the session, from 0 on. */
  first: Result
  open(path: string): Promise<Result>
}

async function main(title: string, answer: (path: string, response: ServerResponse) => void, checks: (live: Live) => Promise<void>, first?: string): Promise<void> {
  const executable = await findBrowserExecutable()
  if (!executable) {
    console.log(`SKIP ${title}: no Chromium executable found; set TAU_BROWSER_PATH to run.`)
    return
  }
  const folder = await mkdtemp(join(tmpdir(), 'tau-browser-tool-live-'))
  const kept = { profile: process.env.TAU_BROWSER_PROFILE_DIR, connect: process.env.TAU_BROWSER_CONNECT_PORT }
  process.env.TAU_BROWSER_PROFILE_DIR = join(folder, 'profile')
  delete process.env.TAU_BROWSER_CONNECT_PORT
  const server = createServer((request, response) => answer(new URL(request.url ?? '/', 'http://x').pathname, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const watchdog = setTimeout(() => {
    console.error(`FAIL ${title} exceeded 170 seconds`)
    process.exit(1)
  }, 170_000)
  try {
    // Without a screen, the browser has to go hidden by itself.
    const noScreen = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    const started = await act({ action: 'open', ...(first ? { url: base + first } : {}), ...(noScreen ? {} : { headless: true }) })
    if (!started.ok && process.platform === 'linux' && process.getuid?.() === 0) {
      console.log(`SKIP ${title}: Chromium does not start as root without a flag of its own.`)
      return
    }
    assert.ok(started.ok, started.text)
    if (noScreen) assert.match(started.text, /headless, because no window/)
    await checks({ base, folder, first: started, open: path => act({ action: 'navigate', url: base + path }) })
    console.log(`\n${passed} checks passed: ${title} (${executable}).`)
  } finally {
    clearTimeout(watchdog)
    await getBrowserSession().closeBrowser().catch(() => undefined)
    server.closeAllConnections()
    server.close()
    for (const [name, was] of [['TAU_BROWSER_PROFILE_DIR', kept.profile], ['TAU_BROWSER_CONNECT_PORT', kept.connect]] as const) {
      if (was === undefined) delete process.env[name]
      else process.env[name] = was
    }
    await rm(folder, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }).catch(() => undefined)
  }
}

/** Runs a file of live checks and ends the program with its result. */
export function live(title: string, answer: (path: string, response: ServerResponse) => void, checks: (live: Live) => Promise<void>, first?: string): void {
  main(title, answer, checks, first).then(() => process.exit(process.exitCode ?? 0), (error: unknown) => {
    console.error(`FAIL ${title} after ${passed} checks:`, error)
    process.exit(1)
  })
}
