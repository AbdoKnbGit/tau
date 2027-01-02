/**
 * `/memory clean`: which notes of a project can be joined or removed.
 *
 * The model is asked beside the conversation. From all names and descriptions
 * it picks what is worth reading, then it reads that in parts and proposes
 * changes. Nothing is changed here (changeNotes.ts), and no answer is trusted:
 * a proposal that does not hold is dropped.
 */
import { existsSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import { join } from 'path'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { getFsImplementation } from '../utils/fsOperations.js'
import { planLearned, sentenceOf } from './learned.js'
import {
  cut,
  ENTRYPOINT_NAME,
  indexFill,
  isRule,
  listsNote,
  noteType,
  oneLine,
  withoutBom,
} from './memoryIndex.js'
import type { MemoryType } from './memoryTypes.js'

export type Note = {
  /** Its name in the notes folder. */
  file: string
  text: string
  size: number
  name: string
  description: string
  type: MemoryType | undefined
  changedAt: number
}

export type NoteChange = {
  /** These go, the oldest first. */
  notes: Note[]
  /** This takes their place. */
  joined?: { file: string; text: string }
  /** Why a note can go without one. */
  reason?: string
  /** This goes to what holds in all projects (/learn) in their place. */
  forAll?: string
}

export type NoteSearch = {
  changes: NoteChange[]
  /** What went wrong with parts of it. */
  failures: string[]
  /** Notes that were worth reading, and were too many for one time. */
  left: number
  /** Notes that are too large for the model's window. */
  tooLarge: number
}

/** Asks the model one question, with `rules` as its instructions. */
export type Ask = (rules: string, question: string) => Promise<string>

/** What one question may hold, in bytes: more is not weighed with care. */
const LARGEST_PART = 60_000
/** What one clean-up reads. The next one goes on. */
const MOST_READ = 300_000
const LONGEST_NAME = 60

const sizeOf = (text: string): number => Buffer.byteLength(text, 'utf8')
const total = (notes: readonly Note[]): number =>
  notes.reduce((sum, note) => sum + note.size, 0)

/** The notes of a folder, the oldest first. Any other Markdown file in it is none. */
export async function readNotes(memoryDir: string): Promise<Note[]> {
  const index = await readFile(join(memoryDir, ENTRYPOINT_NAME), 'utf8').catch(
    () => '',
  )
  const notes: Note[] = []
  const entries = await readdir(memoryDir, { withFileTypes: true }).catch(
    () => [],
  )
  for (const entry of entries) {
    const file = entry.name
    // A link to a file elsewhere is no file of this folder.
    if (!entry.isFile() || !/\.md$/i.test(file)) continue
    if (file.toUpperCase() === 'MEMORY.MD') continue
    const path = join(memoryDir, file)
    try {
      const bytes = await readFile(path)
      const text = bytes.toString('utf8')
      // In another encoding it could not be put back as it was.
      if (!Buffer.from(text, 'utf8').equals(bytes)) continue
      const { frontmatter, content } = parseFrontmatter(withoutBom(text))
      const type = noteType(frontmatter)
      const name = oneLine(frontmatter.name)
      const description = oneLine(frontmatter.description)
      if (!type && !(name && description) && !listsNote(index, memoryDir, file))
        continue
      notes.push({
        file,
        text,
        size: bytes.length,
        name: name || file.replace(/\.md$/i, ''),
        description: description || oneLine(cut(content.trim(), 200)),
        type,
        changedAt: (await stat(path)).mtimeMs,
      })
    } catch {
      // Gone since, or not readable.
    }
  }
  return notes.sort(
    (a, b) => a.changedAt - b.changedAt || (a.file < b.file ? -1 : 1),
  )
}

/** How full the list of notes is, as a share. Undefined without a list. */
export function notesListFill(memoryDir: string): number | undefined {
  try {
    return indexFill(
      getFsImplementation().readFileSync(join(memoryDir, ENTRYPOINT_NAME), {
        encoding: 'utf8',
      }),
    )
  } catch {
    return undefined
  }
}

const PURPOSE =
  'You tidy the notes that a coding agent keeps about a project. Every conversation opens with a list of them, one line for each note, and that list has room for only so many.'

const PICK_FOR_ALL = `
- a note that holds in all of the user's projects, not only in this one: who the user is, how they want to be answered, what it says is for all their work, or a trap of a tool or a system. These go into one group.`

const pick = (learned: Learned): string => `${PURPOSE}

You get all notes: number, kind, date of the last change, size in bytes, name and description. Pick those worth reading in full, because some of them can probably be joined into one or removed:
- notes about the same subject, or steps of the same work
- finished work and solved problems, of which at most a lesson is still useful
- a note that a newer one repeats or corrects${learned ? PICK_FOR_ALL : ''}

Put notes that may belong together into one group, up to 12 of them. Finished work on different subjects can share a group too. Notes of the kind user, feedback or invariant hold the user's own rules, and can only be joined with each other. Leave out what stands on its own and is still useful. Begin with the group that frees the most room.

Answer only with the groups, as note numbers:
<group>3, 4, 9</group>
<group>17, 21</group>
If nothing is worth reading, answer <none/>.`

/** The lines of `/learn`, while it is in use. */
type Learned = readonly string[] | undefined

// After all the rest, which the models follow less carefully when this stands in between.
const proposeForAll = (learned: readonly string[]): string => `

There is one more kind of change. A note that holds in all of the user's projects, and not only in this one, moves to a list for all projects. Propose this for each such note, also for the user's own rules:
<general note="5">What it says, in one short sentence.</general>

Every conversation in every project opens with that list, so it takes only:
- who the user is, what they know, and how they want to be answered
- what the note itself says is for all of the user's projects or all their work
- a proven trap of a tool or a system that other projects will meet too
How the user wants the code, the texts, the commits or the releases is a rule of this project and stays a note, unless the note says that it is for all projects. So does everything that is about this project, its files, its commands, its features or the people who use it, also if only the reason is. Do this only if one sentence of up to 250 characters says all that is useful in the note. If the list says it already, answer with that sentence as it stands there.${learned.length > 0 ? ` The list says now:\n${learned.join('\n')}\n\n` : ' The list is still empty.\n\n'}For all the other notes the rules above hold as they are. Look at each note that you want to remove once more: if a command, a number or a lesson in it stands nowhere else, join it with the note that is about the same thing.`

const propose = (learned: Learned): string => `${PURPOSE} The notes are all that a later conversation knows of earlier work, so nothing useful may get lost.

You get some notes in full. Propose a change only where it clearly helps: many notes are fine as they are. There are two kinds of changes.

One note in the place of two or more:
<join notes="3, 4, 9">
---
name: a short name
description: one line, up to 120 characters, that says what the note is about and when it helps
---
The new note in Markdown.
</join>

A note that is of no use any more:
<remove note="17">The reason, in one sentence.</remove>

A joined note keeps, in the words of the old ones: decisions and the reasons for them, what the user asked for, lessons and traps, measured numbers, commands, paths, commit and issue numbers, links like [[name]], and whatever is still open. Where notes disagree, the newest is right. It leaves out how the work went step by step, states that are over, and what was said twice, so it is much shorter than the old notes together. Add nothing that they do not say.

Remove a note only if nothing in it is needed any more: its subject is gone, or the code, the git history or another of these notes says all of it. If a command, a number or a lesson in it stands nowhere else, join the note instead. When in doubt, leave it.

Notes of the kind user, feedback or invariant hold the user's own rules. Never remove one. Join them only with each other, only if they are about the same thing, and keep every rule.

Write in the language of the notes. If no change is worth making, answer <none/>.${learned ? proposeForAll(learned) : ''}`

const date = (time: number): string => new Date(time).toISOString().slice(0, 10)

/** Files of the project that a note names and that are not there any more. */
function goneFiles(text: string, root: string): string[] {
  const paths = text
    .replaceAll('\\', '/')
    .match(/(?:[\w.@-]{1,99}\/)+[\w.@-]{1,99}\.[a-z]\w{0,9}\b/gi)
  return [...new Set(paths)]
    .filter(
      path =>
        existsSync(join(root, path.slice(0, path.indexOf('/')))) &&
        !existsSync(join(root, path)),
    )
    .slice(0, 5)
}

/** In parts of at most `largest` bytes; what is larger by itself is left out. */
function inParts<T>(
  items: readonly T[],
  size: (item: T) => number,
  largest: number,
): T[][] {
  const parts: T[][] = []
  let room = 0
  for (const item of items) {
    const taken = size(item)
    if (taken > largest) continue
    if (taken > room) {
      parts.push([])
      room = largest
    }
    parts.at(-1)!.push(item)
    room -= taken
  }
  return parts
}

/** Runs `job` for every item, `width` at a time. */
async function each<T>(
  items: readonly T[],
  width: number,
  job: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items]
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (queue.length > 0) await job(queue.shift()!)
    }),
  )
}

const numbersIn = (text: string): number[] => [
  ...new Set((text.match(/\d+/g) ?? []).map(Number)),
]

/** Some servers leave a model's thoughts in its answer, drafts included. */
const withoutThoughts = (answer: string): string =>
  answer.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')

export type SearchProgress = { done: number; parts: number; changes: number }

export type SearchOptions = {
  ask: Ask
  /** How many tokens the model's window holds. */
  window: number
  /** How many questions at the same time. */
  atOnce: number
  /** The project's folder, to see which files are gone. */
  root: string
  /** What holds in all projects, if notes may go there. */
  learned?: readonly string[]
  signal: AbortSignal
  onProgress?: (progress: SearchProgress) => void
}

/**
 * What a clean-up reads at most, in tokens. Notes are full of paths and
 * numbers: some models count a token for less than three bytes of them.
 */
export function mostRead(notes: readonly Note[]): number {
  return Math.ceil(
    (notes.length * 150 + Math.min(total(notes), MOST_READ)) / 2.5,
  )
}

export async function findNoteChanges(
  notes: readonly Note[],
  { ask, window, atOnce, root, learned, signal, onProgress }: SearchOptions,
): Promise<NoteSearch> {
  // A quarter of the window in bytes, at four bytes a token.
  const largest = Math.min(LARGEST_PART, window)
  const failures: string[] = []
  const tryTo = async (question: () => Promise<void>): Promise<void> => {
    if (signal.aborted) return
    try {
      await question()
    } catch (error) {
      if (!signal.aborted) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
  }

  const known = new Map(notes.map((note, at) => [at + 1, note]))
  let groups: number[][] = [[...known.keys()]]
  if (total(notes) > largest) {
    const lines = [...known].map(
      ([number, note]) =>
        `${number}. ${note.type ?? 'note'}, ${date(note.changedAt)}, ${note.size}: ${note.name}: ${cut(note.description, 200)}\n`,
    )
    const parts = inParts(lines, sizeOf, largest)
    const picked = parts.map((): number[][] => [])
    await each([...parts.entries()], atOnce, ([at, part]) =>
      tryTo(async () => {
        const answer = await ask(
          pick(learned),
          `Today is ${date(Date.now())}.\n\n${part.join('')}`,
        )
        for (const [, group] of withoutThoughts(answer).matchAll(
          /<group>([^<]*)<\/group>/gi,
        )) {
          picked[at]!.push(numbersIn(group!))
        }
      }),
    )
    groups = picked.flat()
  }

  const chosen = new Set<number>()
  const parts: number[][] = []
  const sizeOfNote = (number: number): number => known.get(number)!.size
  let read = 0
  let left = 0
  let tooLarge = 0
  for (const group of groups) {
    const fresh = group
      .filter(number => known.has(number) && !chosen.has(number))
      .sort((a, b) => a - b)
    for (const number of fresh) chosen.add(number)
    tooLarge += fresh.filter(number => sizeOfNote(number) > largest).length
    for (const part of inParts(fresh, sizeOfNote, largest)) {
      const size = total(part.map(number => known.get(number)!))
      if (read + size > MOST_READ) {
        left += part.length
      } else {
        read += size
        parts.push(part)
      }
    }
  }

  const found = parts.map((): NoteChange[] => [])
  let done = 0
  const report = () =>
    onProgress?.({ done, parts: parts.length, changes: found.flat().length })
  report()
  await each([...parts.entries()], atOnce, async ([at, part]) => {
    await tryTo(async () => {
      const texts = part.map(number => {
        const note = known.get(number)!
        const gone = goneFiles(note.text, root)
        return [
          `<note number="${number}" kind="${note.type ?? 'note'}" changed="${date(note.changedAt)}"${gone.length > 0 ? ` names-files-that-are-gone="${gone.join(', ')}"` : ''}>`,
          note.text.trim(),
          '</note>',
        ].join('\n')
      })
      const answer = await ask(
        propose(learned),
        `Today is ${date(Date.now())}.\n\n${texts.join('\n\n')}`,
      )
      if (signal.aborted) return
      found[at] = readChanges(
        answer,
        new Map(part.map(number => [number, known.get(number)!])),
        learned !== undefined,
      )
    })
    done++
    report()
  })
  return { changes: found.flat(), failures, left, tooLarge }
}

/** The changes in an answer about `notes`. What does not hold is left out. */
function readChanges(
  answer: string,
  notes: Map<number, Note>,
  isLearning: boolean,
): NoteChange[] {
  const changes: NoteChange[] = []
  for (const [, tag, about, body] of withoutThoughts(answer).matchAll(
    /<(join|remove|general)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi,
  )) {
    const kind = tag!.toLowerCase()
    // Only what stands in `notes="…"`: a number elsewhere is about something else.
    const numbers = numbersIn(
      /\bnotes?\s*=\s*["']?([\d\s,;#]*)/i.exec(about!)?.[1] ?? '',
    )
    const old = numbers
      .sort((a, b) => a - b)
      .flatMap(number => notes.get(number) ?? [])
    if (old.length === 0 || old.length < numbers.length) continue

    let change: NoteChange | undefined
    if (kind === 'general') {
      const plan = planLearned({ content: oneLine(body) })
      if (isLearning && !('problem' in plan)) {
        // As it will stand in the list, or stands there already.
        change = {
          notes: old,
          forAll: sentenceOf(plan.added[0] ?? plan.known[0]!),
        }
      }
    } else if (kind === 'remove') {
      const reason = oneLine(body)
      if (reason && !old.some(note => isRule(note.type))) {
        change = { notes: old, reason }
      }
    } else if (old.length > 1) {
      const rules = old.filter(note => isRule(note.type)).length
      const joined =
        rules === 0 || rules === old.length
          ? joinedNote(body!, old)
          : undefined
      if (joined) change = { notes: old, joined }
    }
    if (!change) continue
    // Each note once: a later proposal would be about a note that is gone.
    for (const number of numbers) notes.delete(number)
    changes.push(change)
  }
  return changes
}

/** The last line of a joined note. By it, a search for an old name finds the note. */
const REPLACES = /^Replaces: (.+)\.\s*$/gm

const namesOf = ({ file, text }: Note): string[] => [
  file.replace(/\.md$/i, ''),
  ...[...text.matchAll(REPLACES)].flatMap(([, names]) => names!.split(', ')),
]

/** The note that takes the place of `old`, if the model's text is good for one. */
function joinedNote(
  answer: string,
  old: readonly Note[],
): NoteChange['joined'] {
  const text = answer
    .trim()
    .replace(/^```(?:markdown|md)?\s*\n([\s\S]*)\n```$/i, '$1')
  const { frontmatter, content } = parseFrontmatter(`${text}\n`)
  const name = oneLine(frontmatter.name)
  const description = oneLine(frontmatter.description)
  const file = fileName(name)
  const body = content.replace(REPLACES, '').trim()
  if (!file || !description || !body) return

  const newest = old.at(-1)!
  // Claude Code, which can share the folder, puts the type under `metadata`.
  const nested =
    typeof parseFrontmatter(withoutBom(newest.text)).frontmatter.metadata ===
    'object'
  const replaced = new Set(old.flatMap(namesOf))
  replaced.delete(file.replace(/\.md$/, ''))
  const note = [
    '---',
    `name: ${JSON.stringify(cut(name, 80))}`,
    `description: ${JSON.stringify(cut(description, 300))}`,
    ...(nested ? ['metadata:'] : []),
    `${nested ? '  ' : ''}type: ${newest.type ?? 'project'}`,
    '---',
    '',
    body,
    '',
    `Replaces: ${[...replaced].join(', ')}.`,
    '',
  ].join('\n')
  return sizeOf(note) < total(old) ? { file, text: note } : undefined
}

/** A name every system takes, in any script. */
function fileName(name: string): string | undefined {
  const words = [...name.normalize('NFC').toLowerCase()]
    .map(character => (/[\p{L}\p{M}\p{N}]/u.test(character) ? character : '-'))
    .join('')
    .replace(/-+/g, '-')
  const short = cutAtWord(words.replace(/^-|-$/g, ''))
  if (!short) return
  // Devices on Windows, and the list itself where case does not count.
  return /^(?:con|prn|aux|nul|com\d|lpt\d|memory)$/.test(short)
    ? `note-${short}.md`
    : `${short}.md`
}

function cutAtWord(words: string): string {
  const characters = [...words]
  if (characters.length <= LONGEST_NAME) return words
  const kept = characters.slice(0, LONGEST_NAME).join('')
  const dash = kept.lastIndexOf('-')
  return dash > 0 ? kept.slice(0, dash) : kept
}
