/**
 * Makes the changes that the user accepted in `/memory clean`, and takes them
 * back with `/memory undo`.
 *
 * Before the first change, all texts concerned are saved in one file, which is
 * not touched again. It lies outside the notes folder, where no search for a
 * note comes across it. What somebody else changed in the meantime stays as it
 * is, in both directions.
 */
import { createHash } from 'crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
} from 'fs'
import { join } from 'path'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../utils/file.js'
import type { Note, NoteChange } from './cleanUpNotes.js'
import {
  type LearnedPlan,
  planLearned,
  saveLearned,
  takeBackLearned,
} from './learned.js'
import {
  ENTRYPOINT_NAME,
  memoryIndexLine,
  noteKey,
  putBackInIndex,
  replaceInIndex,
} from './memoryIndex.js'

/** So many clean-ups of a project can be taken back. */
const KEPT_BACKUPS = 10
/** What stands for a byte that is not UTF-8. */
const UNREADABLE = String.fromCodePoint(0xfffd)

/** MEMORY.md before and after, with `\n` at the end of each line. */
export type ListChange = { before: string; after: string }

type Saved = {
  folder: string
  files: {
    file: string
    /** Null where there is no file. */
    before: string | null
    after: string | null
    changedAt?: number
  }[]
  list: ListChange
  /** Lines that went to what holds in all projects. */
  learned?: string[]
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (isENOENT(error)) return null
    throw error
  }
}

const withoutCR = (text: string | null): string =>
  text?.replaceAll('\r\n', '\n') ?? ''

function changeList(
  memoryDir: string,
  change: (list: string) => string,
): ListChange {
  const path = join(memoryDir, ENTRYPOINT_NAME)
  let before = ''
  try {
    const raw = readText(path)
    before = withoutCR(raw)
    const after = change(before)
    // Another encoding than UTF-8 would not survive.
    if (after !== before && !raw?.includes(UNREADABLE)) {
      writeFileSyncAndFlush_DEPRECATED(
        path,
        raw?.includes('\r\n') ? after.replaceAll('\n', '\r\n') : after,
        { encoding: 'utf8' },
      )
      return { before, after }
    }
  } catch (error) {
    // The notes are changed already, and the list comes right without it: a
    // conversation opens with a line for each note that is there, and with none
    // for the others (memoryIndexView).
    logForDebugging(`Could not update the list of notes: ${error}`)
  }
  return { before, after: before }
}

function write(path: string, text: string, changedAt: number | undefined): void {
  writeFileSyncAndFlush_DEPRECATED(path, text, { encoding: 'utf8' })
  if (changedAt === undefined) return
  try {
    // A note is as old as what it says.
    utimesSync(path, new Date(), new Date(changedAt))
  } catch {
    // Not every file system lets us.
  }
}

function backupFolder(memoryDir: string): string {
  const id = createHash('sha256').update(memoryDir).digest('hex').slice(0, 16)
  return join(getClaudeConfigHomeDir(), 'backups', 'notes', id)
}

function backups(folder: string): string[] {
  try {
    return readdirSync(folder).sort()
  } catch {
    return []
  }
}

/** `file`, or the same with a number, if another note has that name. */
function freeName(
  memoryDir: string,
  file: string,
  own: ReadonlySet<string>,
  taken: ReadonlySet<string>,
): string {
  for (let number = 1; ; number++) {
    const name = number === 1 ? file : file.replace(/\.md$/, `-${number}.md`)
    const key = noteKey(name)
    if (taken.has(key)) continue
    if (own.has(key) || !existsSync(join(memoryDir, name))) return name
  }
}

/** Notes that are gone now, and what took their place. */
export type ChangeMade = { gone: string[] } & Pick<NoteChange, 'joined' | 'forAll'>

export type NotesChanged = {
  made: ChangeMade[]
  /** Not made completely: a note is no longer as the model read it, or in use. */
  left: NoteChange[]
  list: ListChange
  /** What holds in all projects, if notes went there. */
  learned?: ListChange
}

/** As many of `moves`, from the first on, as the list for all projects has room for. */
function planMoves(moves: readonly NoteChange[]): {
  fit: readonly NoteChange[]
  plan?: LearnedPlan
} {
  for (let count = moves.length; count > 0; count--) {
    const fit = moves.slice(0, count)
    const plan = planLearned({
      content: fit.map(({ forAll }) => `- ${forAll}`).join('\n'),
    })
    if (!('problem' in plan)) return { fit, plan }
  }
  return { fit: [] }
}

/** Throws before anything is changed if the old texts cannot be saved. */
export function changeNotes(
  memoryDir: string,
  changes: readonly NoteChange[],
): NotesChanged {
  const left: NoteChange[] = []
  const planned: NoteChange[] = []
  const taken = new Set<string>()
  const files: Saved['files'] = []
  const inList = (list: string, changed: readonly ChangeMade[]): string =>
    changed.reduce(
      (text, { gone, joined }) =>
        replaceInIndex(
          text,
          memoryDir,
          gone,
          joined && memoryIndexLine(joined.file, joined.text),
        ),
      list,
    )
  const isAsRead = ({ file, text }: Note): boolean => {
    try {
      return readText(join(memoryDir, file)) === text
    } catch {
      return false
    }
  }
  const ready = changes.filter(({ notes }) => notes.every(isAsRead))
  const { fit, plan } = planMoves(
    ready.filter(({ forAll }) => forAll !== undefined),
  )
  for (const change of changes) {
    if (
      !ready.includes(change) ||
      (change.forAll !== undefined && !fit.includes(change))
    ) {
      left.push(change)
      continue
    }
    const own = new Set(change.notes.map(note => noteKey(note.file)))
    const joined = change.joined && {
      ...change.joined,
      file: freeName(memoryDir, change.joined.file, own, taken),
    }
    const newKey = joined && noteKey(joined.file)
    if (newKey) taken.add(newKey)
    for (const { file, text, changedAt } of change.notes) {
      files.push({
        file,
        before: text,
        after: noteKey(file) === newKey ? joined!.text : null,
        changedAt,
      })
    }
    if (joined && !own.has(newKey!)) {
      files.push({ file: joined.file, before: null, after: joined.text })
    }
    planned.push({ ...change, ...(joined && { joined }) })
  }

  if (planned.length > 0) {
    const before = withoutCR(readText(join(memoryDir, ENTRYPOINT_NAME)))
    const after = inList(
      before,
      planned.map(({ notes, joined }) => ({
        gone: notes.map(note => note.file),
        joined,
      })),
    )
    const saved: Saved = {
      folder: memoryDir,
      files,
      list: { before, after },
      ...(plan && { learned: plan.added }),
    }
    const folder = backupFolder(memoryDir)
    mkdirSync(folder, { recursive: true })
    writeFileSyncAndFlush_DEPRECATED(
      join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
      JSON.stringify(saved, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
    for (const old of backups(folder).slice(0, -KEPT_BACKUPS)) {
      try {
        unlinkSync(join(folder, old))
      } catch {
        // The next clean-up tries again.
      }
    }
  }

  if (plan) saveLearned(plan, false)
  const made: ChangeMade[] = []
  for (const change of planned) {
    const { notes, joined, forAll } = change
    const gone: string[] = []
    try {
      if (joined) {
        write(join(memoryDir, joined.file), joined.text, notes.at(-1)!.changedAt)
      }
      for (const { file } of notes) {
        try {
          if (!joined || noteKey(file) !== noteKey(joined.file)) {
            unlinkSync(join(memoryDir, file))
          }
          gone.push(file)
        } catch (error) {
          // Another program has it open. The note and its line stay.
          if (isENOENT(error)) gone.push(file)
        }
      }
      if (gone.length > 0) made.push({ gone, joined, forAll })
      // It would only repeat the old notes, which are all in use.
      else if (joined) unlinkSync(join(memoryDir, joined.file))
    } catch {
      // The joined note could not be written, so the old ones are all there.
    }
    if (gone.length < notes.length) left.push(change)
  }
  return {
    made,
    left,
    list: changeList(memoryDir, text => inList(text, made)),
    learned: plan,
  }
}

export type NotesPutBack = {
  /** Notes that are there again as they were. */
  back: string[]
  /** Joined notes that are gone again. */
  out: string[]
  /** Left alone: changed since, or not writable. */
  kept: string[]
  list: ListChange
  /** What holds in all projects, if notes had gone there. */
  learned?: ListChange
}

/** Takes the last clean-up back. Undefined if there is none. */
export function undoNoteChanges(memoryDir: string): NotesPutBack | undefined {
  const folder = backupFolder(memoryDir)
  const name = backups(folder).findLast(file => file.endsWith('.json'))
  if (!name) return
  const saved = JSON.parse(readFileSync(join(folder, name), 'utf8')) as Saved

  const back: string[] = []
  const out: string[] = []
  const kept: string[] = []
  let canTryAgain = false
  mkdirSync(memoryDir, { recursive: true })
  for (const { file, before, after, changedAt } of saved.files) {
    const path = join(memoryDir, file)
    try {
      const now = readText(path)
      if (now === before) continue
      if (now !== after) {
        kept.push(file)
      } else if (before === null) {
        unlinkSync(path)
        out.push(file)
      } else {
        write(path, before, changedAt)
        back.push(file)
      }
    } catch {
      // Another program has it open.
      kept.push(file)
      canTryAgain = true
    }
  }

  const { before: old, after: then } = saved.list
  const list = changeList(memoryDir, text =>
    text === then && kept.length === 0
      ? old
      : putBackInIndex(
          replaceInIndex(text, memoryDir, [...out, ...back]),
          old,
          memoryDir,
          back,
        ),
  )
  // The next undo takes back the clean-up before this one. What was left alone
  // can still be found in the file.
  let learned: ListChange | undefined
  if (!canTryAgain) {
    // The notes say it again.
    if (saved.learned?.length) {
      learned = takeBackLearned({ added: saved.learned, removed: [] })
    }
    renameSync(join(folder, name), join(folder, `${name}.undone`))
  }
  return { back, out, kept, list, learned }
}
