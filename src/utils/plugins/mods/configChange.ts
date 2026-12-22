import { errorMessage } from '../../errors.js'
import type { ConfigValue } from './configApi.js'
import { hasModEvent } from './manager.js'

/**
 * Writes a setting the person changed (a /config row, the /theme pick). With
 * no mod on `config.set` that is all, at once. Else the mods see the change
 * first: `write` gets the value they left, and the promise says why the
 * setting stays as it was, when one refused it.
 */
export function writeConfigRow<T extends ConfigValue>(
  id: string, value: T, previous: ConfigValue, write: (value: T) => void, options?: readonly string[],
): Promise<string | undefined> | undefined {
  if (!hasModEvent('config.set')) {
    write(value)
    return undefined
  }
  return import('./configApi.js')
    .then(({ changeConfigRow }) => changeConfigRow(id, value, previous, write, options))
    .catch(error => errorMessage(error))
}
