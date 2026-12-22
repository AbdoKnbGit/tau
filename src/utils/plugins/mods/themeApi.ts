import type { ModRecord } from './runtime.js'

/** The attributes a theme may name, as Claude Code 2.1.354 takes them. */
const ATTRIBUTES = ['backdrop', 'overrideColorScheme', 'colors', 'sound', 'style']
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const isRecord = (value: unknown): value is ModRecord => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * `$.theme.set`: checked by name as Claude Code checks it. A theme dresses the
 * desktop and mobile apps, which do not attach to Tau, so nothing draws it and
 * the mod reads that in the answer, as it does in a plain terminal there.
 */
export function setModTheme(theme: ModRecord): ModRecord {
  for (const name of Object.keys(theme))
    if (!ATTRIBUTES.includes(name))
      throw new Error(`theme.set does not know the attribute ${JSON.stringify(name)}: this build takes ${ATTRIBUTES.join(', ')}`)
  if (ATTRIBUTES.every(name => theme[name] === undefined))
    throw new Error(`theme.set needs at least one of ${ATTRIBUTES.join(', ')}; $.theme.clear() clears the theme`)
  const scene = isRecord(theme.backdrop) ? theme.backdrop.scene : undefined
  if (scene !== undefined && (typeof scene !== 'string' || !NAME.test(scene)))
    throw new Error('theme.set: a scene is 1 to 64 of letters, digits, _ or -')
  return {
    isDrawn: false,
    requestId: scene === undefined ? 'theme' : 'backdrop',
    reason: 'a terminal draws no theme: it dresses the desktop or mobile app, and none attaches to Tau',
  }
}

export const clearModTheme = (): ModRecord => ({ isDrawn: false, reason: 'the theme is cleared' })

/** `$.ui.place`: a row of the conversation the mod draws, which Tau's
 * transcript has no place for yet. */
export function placeModRow(row: ModRecord): ModRecord {
  if (typeof row.id !== 'string' || !NAME.test(row.id)) throw new Error('ui.place: id is 1 to 64 of letters, digits, _ or -')
  return { isPlaced: false, reason: 'Tau draws no placed rows yet' }
}
