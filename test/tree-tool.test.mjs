// The Tree tool from the built bundle, on a real folder with the real ripgrep:
// the listing, ignore files, depth, include_ignored, read-deny rules, input
// errors, and byte-identical output for the same folder. Runs on every CI OS,
// which is the check that it behaves the same on Windows, macOS and Linux.
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { pathToFileURL } from 'node:url'

const distPath = resolve('dist/tau.mjs')
const auditPath = join(dirname(distPath), `.tree-tool-audit-${process.pid}-${Date.now()}.mjs`)
let source = readFileSync(distPath, 'utf8')
source = source.replace(/\nvoid main\d*\(\);\r?\n/, '\n')
source += `
export function __treeToolAudit() {
  init_TreeTool(); init_GlobTool();
  return { TreeTool, GlobTool };
}
`
writeFileSync(auditPath, source)
let audit
try {
  audit = (await import(pathToFileURL(auditPath).href)).__treeToolAudit()
} finally {
  unlinkSync(auditPath)
}
const { TreeTool, GlobTool } = audit

const root = mkdtempSync(join(tmpdir(), 'tau-tree-'))
after(() => rmSync(root, { recursive: true, force: true }))
const put = (path, text) => {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
put('.gitignore', 'node_modules/\n.env\n')
put('README.md', '# demo\n')
put('main.py', 'print(1)\n'.repeat(100))
put('src/app.ts', 'export const a = 1\n')
put('src/util/io.ts', 'export {}\n')
put('.github/workflows/ci.yml', 'on: push\n')
put('node_modules/pkg/index.js', '')
put('node_modules/pkg/package.json', '{}')
put('.env', 'SECRET=1\n')
put('secret/keys.txt', 'k\n')

function context(alwaysDenyRules = {}) {
  return {
    abortController: new AbortController(),
    getAppState: () => ({
      toolPermissionContext: {
        mode: 'default',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules,
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      },
    }),
  }
}

async function tree(input, rules) {
  const { data } = await TreeTool.call(input, context(rules))
  return data
}

test('lists the folder: folders first with counts, files with sizes, ignored places named', async () => {
  const out = await tree({ path: root })
  assert.equal(out.complete, true)
  assert.equal(out.numFiles, 7)
  assert.equal(
    out.tree,
    [
      `${root} (7 files)`,
      '(Left out by .gitignore/.ignore rules: node_modules/, .env. Pass include_ignored: true to list them.)',
      '  .github/ (1 file)',
      '    workflows/ (1 file)',
      '  secret/ (1 file)',
      '    keys.txt (2 B)',
      '  src/ (2 files)',
      '    util/ (1 file)',
      '    app.ts (19 B)',
      '  .gitignore (19 B)',
      '  main.py (900 B)',
      '  README.md (7 B)',
    ].join('\n'),
  )
  const block = TreeTool.mapToolResultToToolResultBlockParam(out, 'toolu_1')
  assert.deepEqual(block, { tool_use_id: 'toolu_1', type: 'tool_result', content: out.tree })
})

test('depth 1 lists only the folder itself; a deeper depth opens more', async () => {
  const shallow = await tree({ path: root, depth: 1 })
  assert.ok(!shallow.tree.includes('workflows/'))
  assert.ok(shallow.tree.includes('  src/ (2 files)'))
  const deep = await tree({ path: root, depth: 3 })
  assert.ok(deep.tree.includes('      ci.yml'))
  assert.ok(deep.tree.includes('      io.ts'))
})

test('include_ignored lists what the ignore files hide, and drops the note', async () => {
  const out = await tree({ path: root, include_ignored: true })
  assert.equal(out.numFiles, 10)
  assert.ok(out.tree.includes('  node_modules/ (2 files)'))
  assert.ok(out.tree.includes('  .env'))
  assert.ok(!out.tree.includes('Left out by'))
})

test('a read-deny rule hides a folder from Tree exactly as from Glob', async () => {
  const rules = { userSettings: ['Read(**/secret/**)'] }
  const out = await tree({ path: root }, rules)
  assert.ok(!out.tree.includes('secret'), out.tree)
  assert.equal(out.numFiles, 6)
  const glob = await GlobTool.call({ pattern: '**/*', path: root }, context(rules))
  assert.ok(!glob.data.filenames.some(name => name.includes('secret')))
})

test('the same folder gives byte-identical output, with or without a trailing separator', async () => {
  const first = await tree({ path: root })
  const again = await tree({ path: root })
  assert.equal(again.tree, first.tree)
  const slashed = await tree({ path: root + '/' })
  assert.equal(slashed.tree.split('\n').slice(1).join('\n'), first.tree.split('\n').slice(1).join('\n'))
})

test('a file or a missing folder is a clear input error', async () => {
  const file = await TreeTool.validateInput({ path: join(root, 'main.py') })
  assert.equal(file.result, false)
  assert.match(file.message, /not a directory.*Read/)
  const missing = await TreeTool.validateInput({ path: join(root, 'nope') })
  assert.equal(missing.result, false)
  assert.match(missing.message, /does not exist/)
  assert.equal((await TreeTool.validateInput({ path: root })).result, true)
})

test('a quoted depth is read as a number, and silly depths are clamped', async () => {
  const parsed = TreeTool.inputSchema.safeParse({ path: root, depth: '1' })
  assert.equal(parsed.success, true)
  assert.equal(parsed.data.depth, 1)
  assert.equal(TreeTool.inputSchema.safeParse({ depth: 0 }).success, false)
  const huge = await tree({ path: root, depth: 999 })
  assert.equal(huge.complete, true)
})

test('read-only, concurrency-safe, a listing for the collapsed view', () => {
  assert.equal(TreeTool.isReadOnly({}), true)
  assert.equal(TreeTool.isConcurrencySafe({}), true)
  assert.deepEqual(TreeTool.isSearchOrReadCommand({}), { isSearch: false, isRead: false, isList: true })
  assert.equal(TreeTool.name, 'Tree')
})
