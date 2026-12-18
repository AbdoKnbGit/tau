import { describe, expect, test } from 'bun:test'
import {
  buildFolderTree,
  compareNames,
  findIgnoredPlaces,
  formatSize,
  listedFilePaths,
  planFolderTree,
  renderFolderTree,
  type TreeLimits,
} from './folderTree.js'

const split = (paths: string[]) => paths.map(p => p.split('/'))
const wide: Omit<TreeLimits, 'depth'> = {
  rootEntries: 50,
  folderEntries: 25,
  maxLines: 300,
}

function render(
  paths: string[],
  limits: TreeLimits,
  sizes: Record<string, number> = {},
  options: { complete?: boolean; notes?: string[] } = {},
): string {
  const root = buildFolderTree(split(paths))
  const plan = planFolderTree(root, limits)
  return renderFolderTree('/repo', root, plan, new Map(Object.entries(sizes)), {
    complete: options.complete ?? true,
    notes: options.notes,
  })
}

describe('buildFolderTree', () => {
  test('counts every file below each folder and skips duplicates', () => {
    const root = buildFolderTree(
      split(['a.txt', 'src/x.ts', 'src/lib/y.ts', 'src/lib/z.ts', 'src/x.ts']),
    )
    expect(root.fileCount).toBe(4)
    expect(root.folders.get('src')!.fileCount).toBe(3)
    expect(root.folders.get('src')!.folders.get('lib')!.fileCount).toBe(2)
    expect(root.files.get('a.txt')).toBe('a.txt')
    expect(root.folders.get('src')!.folders.get('lib')!.files.get('y.ts')).toBe('src/lib/y.ts')
  })

  test('ignores empty segment lists', () => {
    expect(buildFolderTree([[], ['a']]).fileCount).toBe(1)
  })
})

describe('compareNames', () => {
  test('orders case-insensitively, then exactly, the same on every platform', () => {
    expect(['b', 'B', 'a', 'A', '.env', '_x'].sort(compareNames)).toEqual([
      '.env',
      '_x',
      'A',
      'a',
      'B',
      'b',
    ])
  })
})

describe('planFolderTree and renderFolderTree', () => {
  const project = [
    'README.md',
    'main.py',
    'src/app.py',
    'src/util/helpers.py',
    'src/util/io.py',
    'tests/test_app.py',
    '.github/workflows/ci.yml',
  ]

  test('depth 1 lists only the root entries, folders first, with file counts', () => {
    expect(render(project, { depth: 1, ...wide })).toBe(
      [
        '/repo (7 files)',
        '  .github/ (1 file)',
        '  src/ (3 files)',
        '  tests/ (1 file)',
        '  main.py',
        '  README.md',
      ].join('\n'),
    )
  })

  test('depth 2 opens each folder one level, with sizes where known', () => {
    expect(
      render(project, { depth: 2, ...wide }, { 'main.py': 11469, 'src/app.py': 830 }),
    ).toBe(
      [
        '/repo (7 files)',
        '  .github/ (1 file)',
        '    workflows/ (1 file)',
        '  src/ (3 files)',
        '    util/ (2 files)',
        '    app.py (830 B)',
        '  tests/ (1 file)',
        '    test_app.py',
        '  main.py (11 KB)',
        '  README.md',
      ].join('\n'),
    )
  })

  test('caps a folder and sums what is left out', () => {
    const files = ['a/1', 'b/1', 'b/2', 'c/1', 'f1', 'f2', 'f3']
    expect(render(files, { depth: 1, rootEntries: 3, folderEntries: 25, maxLines: 300 })).toBe(
      [
        '/repo (7 files)',
        '  a/ (1 file)',
        '  b/ (2 files)',
        '  c/ (1 file)',
        '  ... 3 more files',
      ].join('\n'),
    )
    expect(render(files, { depth: 1, rootEntries: 2, folderEntries: 25, maxLines: 300 })).toBe(
      [
        '/repo (7 files)',
        '  a/ (1 file)',
        '  b/ (2 files)',
        '  ... 1 more folder (1 file) and 3 more files',
      ].join('\n'),
    )
  })

  test('hands the line budget out level by level, so a big first folder cannot starve the rest', () => {
    const files = [
      ...Array.from({ length: 40 }, (_, i) => `big/f${String(i).padStart(2, '0')}`),
      'mid/m1',
      'mid/m2',
      'zed/z1',
    ]
    const root = buildFolderTree(split(files))
    const plan = planFolderTree(root, { depth: 2, rootEntries: 50, folderEntries: 25, maxLines: 12 })
    // 3 lines for level one, then 9 shared evenly: big gets 3 (two files and
    // the summary), and what mid and zed leave over is simply unused.
    expect(renderFolderTree('/repo', root, plan, new Map(), { complete: true })).toBe(
      [
        '/repo (43 files)',
        '  big/ (40 files)',
        '    f00',
        '    f01',
        '    ... 38 more files',
        '  mid/ (2 files)',
        '    m1',
        '    m2',
        '  zed/ (1 file)',
        '    z1',
      ].join('\n'),
    )
    expect(plan.closedForSpace).toBe(0)
  })

  test('when lines run out, a folder stays closed and is counted, and level one is still whole', () => {
    const files = [...Array.from({ length: 40 }, (_, i) => `big/f${i}`), 'mid/m1', 'mid/m2', 'zed/z1']
    const root = buildFolderTree(split(files))
    const plan = planFolderTree(root, { depth: 2, rootEntries: 50, folderEntries: 25, maxLines: 5 })
    expect(renderFolderTree('/repo', root, plan, new Map(), { complete: true })).toBe(
      ['/repo (43 files)', '  big/ (40 files)', '  mid/ (2 files)', '  zed/ (1 file)', '    z1'].join('\n'),
    )
    expect(plan.closedForSpace).toBe(2)
    expect(plan.entries.length).toBeLessThanOrEqual(5)
  })

  test('folders past the depth stay one line with their count', () => {
    expect(render(['a/b/c/d.txt'], { depth: 2, ...wide })).toBe(
      ['/repo (1 file)', '  a/ (1 file)', '    b/ (1 file)'].join('\n'),
    )
  })

  test('an empty folder says so, and an incomplete walk marks the total', () => {
    expect(render([], { depth: 2, ...wide })).toBe(['/repo (0 files)', '  (no files)'].join('\n'))
    expect(
      render(['a.txt'], { depth: 2, ...wide }, {}, { complete: false, notes: ['(note)'] }),
    ).toBe(['/repo (1+ files)', '(note)', '  a.txt'].join('\n'))
  })

  test('the same files in any order give the same text', () => {
    const shuffled = [...project].reverse()
    expect(render(shuffled, { depth: 3, ...wide })).toBe(render(project, { depth: 3, ...wide }))
  })

  test('listedFilePaths returns only the files the plan shows', () => {
    const root = buildFolderTree(split(project))
    const plan = planFolderTree(root, { depth: 1, ...wide })
    expect(listedFilePaths(plan)).toEqual(['main.py', 'README.md'])
  })

  test('folders the depth limit keeps closed are counted, the first one by its path', () => {
    const root = buildFolderTree(split(['a/b/c/deep.txt', 'a/b/file.txt', 'a/top.txt', 'z/y/x.txt', 'readme.md']))
    const two = planFolderTree(root, { depth: 2, ...wide })
    expect(two.closedAtDepth).toBe(2)
    expect(two.firstClosedAtDepth).toBe('a/b')
    const one = planFolderTree(root, { depth: 1, ...wide })
    expect(one.closedAtDepth).toBe(2)
    expect(one.firstClosedAtDepth).toBe('a')
    // Deep enough to open everything: nothing closed, no path.
    const all = planFolderTree(root, { depth: 4, ...wide })
    expect(all.closedAtDepth).toBe(0)
    expect(all.firstClosedAtDepth).toBeUndefined()
    // A folder closed only to save space is not counted here.
    const tight = planFolderTree(root, { depth: 3, rootEntries: 50, folderEntries: 25, maxLines: 3 })
    expect(tight.closedAtDepth).toBe(0)
  })
})

describe('formatSize', () => {
  test('one decimal below 10, none above, binary units', () => {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(830)).toBe('830 B')
    expect(formatSize(1023)).toBe('1023 B')
    expect(formatSize(1024)).toBe('1.0 KB')
    expect(formatSize(1229)).toBe('1.2 KB')
    expect(formatSize(12 * 1024)).toBe('12 KB')
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(formatSize(310 * 1024 * 1024)).toBe('310 MB')
    expect(formatSize(-1)).toBe('')
  })
})

describe('findIgnoredPlaces', () => {
  test('a whole ignored folder is one place; an ignored file beside listed ones is its own', () => {
    const listed = split(['main.py', 'src/app.py'])
    const every = split([
      'main.py',
      'src/app.py',
      '.venv/lib/a.py',
      '.venv/lib/b.py',
      '.venv/pyvenv.cfg',
      '.env',
      'src/__pycache__/app.pyc',
    ])
    expect(findIgnoredPlaces(listed, every)).toEqual({
      names: ['.venv/', '.env', 'src/__pycache__/'],
      more: 0,
    })
  })

  test('caps the names and counts the rest', () => {
    const every = split(['a/1', 'a/2', 'b/1', 'c/1', 'd/1'])
    expect(findIgnoredPlaces([], every, 2)).toEqual({ names: ['a/', 'b/'], more: 2 })
  })

  test('nothing ignored gives no places', () => {
    const files = split(['a', 'b/c'])
    expect(findIgnoredPlaces(files, files)).toEqual({ names: [], more: 0 })
  })
})
