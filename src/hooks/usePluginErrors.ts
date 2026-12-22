import { useMemo, useSyncExternalStore } from 'react'
import { useAppState } from '../state/AppState.js'
import type { PluginError } from '../types/plugin.js'
import { getModFailures, subscribeModIssues } from '../utils/plugins/mods/issues.js'

/** What went wrong with the plugins: their loader's errors, then their mods'. */
export function usePluginErrors(): PluginError[] {
  const loader = useAppState(state => state.plugins.errors)
  const mods = useSyncExternalStore(subscribeModIssues, getModFailures)
  return useMemo(() => [...loader, ...mods], [loader, mods])
}
