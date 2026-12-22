import { getOriginalCwd } from '../../../bootstrap/state.js'
import { setMascotEnabled } from '../../../components/TauMascot/enabled.js'
import { DEFAULT_OUTPUT_STYLE_NAME, getAllOutputStyles } from '../../../constants/outputStyles.js'
import { describeSpinnerVerbs } from '../../../constants/spinnerVerbs.js'
import { syncLspServerManagerWithSettings } from '../../../services/lsp/manager.js'
import type { AppState } from '../../../state/AppState.js'
import { EXTERNAL_PERMISSION_MODES } from '../../../types/permissions.js'
import { isAgentSwarmsEnabled } from '../../agentSwarmsEnabled.js'
import { normalizeApiKeyForConfig } from '../../authPortable.js'
import { getAutoUpdaterDisabledReason, getGlobalConfig, saveGlobalConfig, type GlobalConfig } from '../../config.js'
import { logForDebugging } from '../../debug.js'
import { isEnvTruthy } from '../../envUtils.js'
import { isFullscreenEnvEnabled } from '../../fullscreen.js'
import { hasAccessToIDEExtensionDiffFeature, isSupportedTerminal } from '../../ide.js'
import { MESSAGE_HEADER_MODES, normalizeMessageHeaderMode } from '../../messageHeader.js'
import { getAPIProvider, PROVIDER_DISPLAY_NAMES } from '../../model/providers.js'
import { describeSubagentModelSetting } from '../../model/subagentModel.js'
import { getInitialSettings, getSettingsForSource, updateSettingsForSource } from '../../settings/settings.js'
import type { SettingsJson } from '../../settings/types.js'
import { clearCliTeammateModeOverride } from '../../swarm/backends/teammateModeSnapshot.js'
import { normalizeThemeSetting, THEME_SETTINGS, type ThemeSetting } from '../../theme.js'
import { mountedThemeWriter } from '../../themeSetter.js'
import { type UserConfigSchema, validateUserConfig } from '../mcpbHandler.js'
import { clearPluginOptionsCache, pluginOptionValues } from '../pluginOptionsStorage.js'
import { dispatchModEvent, modChainSeat, startPluginMods, type ModDispatchOptions } from './manager.js'
import type { ModRecord } from './runtime.js'
import { getModSessionBinding, runWhenModTurnIdle } from './sessionState.js'

// `$.config`: the /config menu's rows, under the keys Claude Code gives them
// where it has the row, and a row for each plugin option. The menu raises
// `config.set` for its own changes too (changeConfigRow).

export type ConfigValue = boolean | string | number | readonly string[]
type ConfigOrigin = { kind: 'composer' } | { kind: 'plugin'; name: string }
type ConfigRow = {
  key: string
  label: string
  description?: string
  kind: 'boolean' | 'choice' | 'text' | 'number'
  value: ConfigValue
  options?: readonly string[]
  provider: { plugin: string; tier: string }
  isLocked: boolean
  /** Absent where only the row's own dialog changes it. */
  write?(value: ConfigValue): void | Promise<void>
}

const ENGINE = { plugin: 'engine', tier: 'core' }

/** The menu's ids that have another name in Claude Code. */
const MENU_KEYS: Readonly<Record<string, string>> = {
  autoCompactEnabled: 'autoCompact', spinnerTipsEnabled: 'tips', prefersReducedMotion: 'reduceMotion',
  thinkingEnabled: 'thinking', fileCheckpointingEnabled: 'checkpoints', terminalProgressBarEnabled: 'progressBar',
  showTurnDuration: 'turnDuration', defaultPermissionMode: 'permissionMode', worktreeBase: 'worktreeBaseRef',
  respectGitignore: 'gitignore', editorMode: 'editor', prStatusFooterEnabled: 'prStatus',
  claudeInChromeDefaultEnabled: 'chrome',
}

/** The menu's words for values that have a name of their own. */
const MENU_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  worktreeBase: { 'Current commit': 'head', 'Remote default branch': 'fresh' },
}

const setAppState = (update: (state: AppState) => AppState): void => getModSessionBinding()?.setAppState?.(update)
const appState = () => getModSessionBinding()?.getAppState?.() as AppState | undefined
const isManaged = (field: keyof SettingsJson) => getSettingsForSource('policySettings')?.[field] !== undefined

/** Writes settings fields and the session's copy of them: Tau's own writes do
 * not wake the watcher that would bring it up to date. */
function writeSettings(source: 'localSettings' | 'userSettings', patch: Partial<SettingsJson>): void {
  const { error } = updateSettingsForSource(source, patch as SettingsJson)
  if (error) throw error
  const merged = getInitialSettings()
  const fields = Object.fromEntries(Object.keys(patch).map(field => [field, merged[field as keyof SettingsJson]]))
  setAppState(state => ({ ...state, settings: { ...state.settings, ...fields } }))
}

const engineRow = (row: Omit<ConfigRow, 'provider' | 'isLocked'> & { isLocked?: boolean }): ConfigRow =>
  ({ isLocked: false, ...row, provider: ENGINE })

/** A toggle or choice of the person's global config. */
const globalRow = (key: string, label: string, field: keyof GlobalConfig, fallback: ConfigValue, options?: readonly string[]): ConfigRow =>
  engineRow({
    key, label, kind: options ? 'choice' : 'boolean', ...(options ? { options } : {}),
    value: (getGlobalConfig()[field] as ConfigValue | undefined) ?? fallback,
    write: value => saveGlobalConfig(current => ({ ...current, [field]: value })),
  })

/** A toggle of a settings file. */
const settingRow = (
  key: string, label: string, source: 'localSettings' | 'userSettings', field: keyof SettingsJson, fallback: boolean, after?: () => void,
): ConfigRow =>
  engineRow({
    key, label, kind: 'boolean', isLocked: isManaged(field),
    value: (getInitialSettings()[field] as boolean | undefined) ?? fallback,
    write: value => {
      writeSettings(source, { [field]: value })
      after?.()
    },
  })

async function engineRows(): Promise<ConfigRow[]> {
  const settings = getInitialSettings()
  const config = getGlobalConfig()
  const state = appState()
  const customKey = process.env.ANTHROPIC_API_KEY
  return [
    engineRow({
      key: 'worktreeBaseRef', label: 'Worktree base ref', kind: 'choice', options: ['fresh', 'head'], isLocked: isManaged('worktree'),
      value: settings.worktree?.base === 'remote-default' ? 'fresh' : 'head',
      write: value => writeSettings('localSettings', { worktree: { base: value === 'fresh' ? 'remote-default' : 'head' } }),
    }),
    globalRow('autoCompact', 'Auto-compact', 'autoCompactEnabled', true),
    settingRow('lspEnabled', 'Background language diagnostics (LSP)', 'localSettings', 'lspEnabled', false, syncLspServerManagerWithSettings),
    settingRow('tips', 'Show tips', 'localSettings', 'spinnerTipsEnabled', true),
    engineRow({ key: 'spinnerVerbs', label: 'Spinner verbs', kind: 'text', value: describeSpinnerVerbs(settings.spinnerVerbs) }),
    settingRow('inlineImagesEnabled', 'Display images', 'localSettings', 'inlineImagesEnabled', true),
    settingRow('inlineImagesAnimated', 'Animate images', 'localSettings', 'inlineImagesAnimated', true),
    settingRow('mermaidDiagrams', 'Draw diagrams', 'localSettings', 'mermaidDiagrams', true),
    settingRow('reduceMotion', 'Reduce motion', 'localSettings', 'prefersReducedMotion', false),
    engineRow({
      key: 'mascotEnabled', label: 'Tau mascot', kind: 'boolean', value: config.mascotEnabled ?? false,
      write: value => setMascotEnabled(value === true),
    }),
    engineRow({
      key: 'thinking', label: 'Thinking mode', kind: 'boolean', isLocked: isManaged('alwaysThinkingEnabled'),
      value: state?.thinkingEnabled ?? settings.alwaysThinkingEnabled ?? true,
      write: value => {
        writeSettings('userSettings', { alwaysThinkingEnabled: value ? undefined : false })
        setAppState(current => ({ ...current, thinkingEnabled: value === true }))
      },
    }),
    ...(isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING) ? []
      : [globalRow('checkpoints', 'Rewind code (checkpoints)', 'fileCheckpointingEnabled', true)]),
    engineRow({
      key: 'verbose', label: 'Verbose output', kind: 'boolean', value: state?.verbose ?? config.verbose,
      write: value => {
        saveGlobalConfig(current => ({ ...current, verbose: value === true }))
        setAppState(current => ({ ...current, verbose: value === true }))
      },
    }),
    globalRow('progressBar', 'Terminal progress bar', 'terminalProgressBarEnabled', true),
    globalRow('turnDuration', 'Show turn duration', 'showTurnDuration', true),
    {
      ...globalRow('messageHeaderMode', 'Message header above replies', 'messageHeaderMode', '', [...MESSAGE_HEADER_MODES]),
      value: normalizeMessageHeaderMode(config.messageHeaderMode),
    },
    engineRow({
      key: 'permissionMode', label: 'Default permission mode', kind: 'choice', isLocked: isManaged('permissions'),
      options: ['default', 'plan', ...EXTERNAL_PERMISSION_MODES.filter(mode => !['default', 'plan', 'bypassPermissions'].includes(mode))],
      value: settings.permissions?.defaultMode ?? 'default',
      write: value => writeSettings('userSettings', { permissions: { defaultMode: value } } as Partial<SettingsJson>),
    }),
    settingRow('askQuestionsInBypassMode', 'Ask questions in bypass mode', 'userSettings', 'askQuestionsInBypassMode', false),
    globalRow('gitignore', 'Respect .gitignore in file picker', 'respectGitignore', true),
    globalRow('copyFullResponse', 'Always copy full response (skip /copy picker)', 'copyFullResponse', false),
    ...(isFullscreenEnvEnabled() ? [globalRow('copyOnSelect', 'Copy on select', 'copyOnSelect', true)] : []),
    engineRow({
      key: 'autoUpdatesChannel', label: 'Auto-update channel', kind: 'text',
      value: getAutoUpdaterDisabledReason() ? 'disabled' : settings.autoUpdatesChannel ?? 'latest',
    }),
    engineRow({
      key: 'theme', label: 'Theme', kind: 'choice', options: THEME_SETTINGS, value: normalizeThemeSetting(config.theme),
      write: value => {
        const theme = value as ThemeSetting, draw = mountedThemeWriter()
        if (draw) draw(theme)
        else saveGlobalConfig(current => ({ ...current, theme }))
      },
    }),
    globalRow('notifChannel', 'Notifications', 'preferredNotifChannel', 'auto',
      ['auto', 'iterm2', 'terminal_bell', 'iterm2_with_bell', 'kitty', 'ghostty', 'notifications_disabled']),
    engineRow({
      key: 'outputStyle', label: 'Output style', kind: 'choice', isLocked: isManaged('outputStyle'),
      options: Object.keys(await getAllOutputStyles(getOriginalCwd())),
      value: settings.outputStyle ?? DEFAULT_OUTPUT_STYLE_NAME,
      write: value => writeSettings('localSettings', { outputStyle: String(value) }),
    }),
    engineRow({
      key: 'language', label: 'Language', kind: 'text', isLocked: isManaged('language'), value: settings.language ?? 'Default (English)',
      write: value => writeSettings('userSettings', { language: String(value).trim() || undefined }),
    }),
    { ...globalRow('editor', 'Editor mode', 'editorMode', 'normal', ['normal', 'vim']), value: config.editorMode === 'vim' ? 'vim' : 'normal' },
    globalRow('prStatus', 'Show PR status footer', 'prStatusFooterEnabled', true),
    engineRow({ key: 'model', label: 'Model', kind: 'text', value: state?.mainLoopModel ?? 'Default (recommended)' }),
    engineRow({
      key: 'subagentModel', label: 'Sub-agent model', kind: 'text',
      value: describeSubagentModelSetting(settings.subagentModel, getAPIProvider(), name => PROVIDER_DISPLAY_NAMES[name]),
    }),
    ...(state && hasAccessToIDEExtensionDiffFeature(state.mcp.clients)
      ? [globalRow('diffTool', 'Diff tool', 'diffTool', 'auto', ['terminal', 'auto'])] : []),
    isSupportedTerminal()
      ? globalRow('autoInstallIdeExtension', 'Auto-install IDE extension', 'autoInstallIdeExtension', true)
      : globalRow('autoConnectIde', 'Auto-connect to IDE (external terminal)', 'autoConnectIde', false),
    globalRow('chrome', 'Tau in Chrome enabled by default', 'claudeInChromeDefaultEnabled', true),
    ...(isAgentSwarmsEnabled() ? [engineRow({
      key: 'teammateMode', label: 'Teammate mode', kind: 'choice', options: ['auto', 'tmux', 'in-process'],
      value: config.teammateMode ?? 'auto',
      write: value => {
        const mode = value as 'auto' | 'tmux' | 'in-process'
        clearCliTeammateModeOverride(mode)
        saveGlobalConfig(current => ({ ...current, teammateMode: mode }))
      },
    })] : []),
    ...(customKey ? [engineRow({
      key: 'apiKey', label: 'Use custom API key', kind: 'boolean',
      value: config.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(customKey)) === true,
    })] : []),
  ]
}

/** A row for each option of an enabled plugin, its secrets left out. */
async function pluginRows(): Promise<ConfigRow[]> {
  const { loadAllPluginsCacheOnly } = await import('../pluginLoader.js')
  const { enabled } = await loadAllPluginsCacheOnly()
  return enabled.flatMap(plugin => {
    const schema = (plugin.manifest.userConfig ?? {}) as UserConfigSchema
    const values = pluginOptionValues(plugin.source, schema)
    return Object.entries(schema).filter(([, field]) => field.sensitive !== true).map(([name, field]): ConfigRow => {
      const options = field.type === 'string' ? field.options : undefined
      const value = values[name]
      return {
        key: `${plugin.name}.${name}`,
        label: field.title,
        ...(field.description ? { description: field.description } : {}),
        kind: options ? 'choice' : field.type === 'boolean' ? 'boolean' : field.type === 'number' ? 'number' : 'text',
        ...(options ? { options } : {}),
        value: value ?? (field.type === 'boolean' ? false : ''),
        provider: { plugin: plugin.source, tier: modChainSeat(plugin.name).origin.tier },
        isLocked: getSettingsForSource('policySettings')?.pluginConfigs?.[plugin.source]?.options?.[name] !== undefined,
        write: next => {
          const { valid, errors } = validateUserConfig({ [name]: next as never }, { [name]: field })
          if (!valid) throw new Error(errors.join('; '))
          if (JSON.stringify(next) === JSON.stringify(value)) return
          // This one field: the merged settings hold other scopes' too.
          const { error } = updateSettingsForSource('userSettings', {
            pluginConfigs: { [plugin.source]: { options: { [name]: next } } },
          } as unknown as SettingsJson)
          if (error) throw error
          clearPluginOptionsCache()
          reloadMods()
        },
      }
    })
  })
}

/** Reloads the mods with their options as they are now, once the call that
 * changed one has its answer and no turn is running. */
function reloadMods(): void {
  setTimeout(() => runWhenModTurnIdle(() => {
    startPluginMods(true).catch(error => logForDebugging(`mods did not reload: ${String(error)}`, { level: 'warn' }))
  }), 0).unref?.()
}

const configRows = async (): Promise<ConfigRow[]> => [...(await engineRows()), ...(await pluginRows())]

/** `$.config.list`: the rows the menu would draw now. */
export async function listConfigRows(): Promise<ModRecord[]> {
  return (await configRows()).map(({ write: _write, ...row }) => row)
}

/** Why a row does not take a value, in Claude Code's words. */
function misfit(row: Pick<ConfigRow, 'kind' | 'options'>, value: unknown): string | undefined {
  if (row.kind === 'boolean') return typeof value === 'boolean' ? undefined : 'takes true or false'
  if (row.kind === 'number') return typeof value === 'number' && Number.isFinite(value) ? undefined : 'takes a number'
  if (typeof value !== 'string') return row.options ? `takes one of: ${row.options.join(', ')}` : 'takes text'
  return !row.options || row.options.includes(value) ? undefined : `takes one of: ${row.options.join(', ')}`
}

/** `config.set` through the mods, then the write with the value they left. */
async function raiseConfigSet(
  row: ConfigRow, value: ConfigValue, origin: ConfigOrigin, signal?: AbortSignal, options?: ModDispatchOptions,
): Promise<ModRecord> {
  return (await dispatchModEvent('config.set', { key: row.key, value, previous: row.value, provider: row.provider, origin }, async e => {
    const refusal = row.isLocked ? 'managed settings own this row'
      : misfit(row, e.value) ?? (row.write ? undefined : `only its own dialog in /config changes ${row.key}`)
    if (refusal) return { deny: refusal }
    try {
      await row.write!(e.value)
    } catch (error) {
      return { deny: error instanceof Error ? error.message : String(error) }
    }
    return { value: e.value }
  }, signal, options)) as ModRecord
}

/** `$.config.set({ key, value })`: `{ value }` once written, or `{ deny }`. */
export async function setConfigRow(plugin: string, input: unknown, signal: AbortSignal): Promise<ModRecord> {
  const { key, value } = (input && typeof input === 'object' ? input : {}) as ModRecord
  if (typeof key !== 'string' || !key || value === undefined) throw new Error('config.set takes { key, value }')
  const row = (await configRows()).find(item => item.key === key)
  if (!row) throw new Error(`$.config.set: no /config row with key ${key} ($.config.list names them)`)
  const seat = modChainSeat(plugin)
  const answer = await raiseConfigSet(row, value as ConfigValue, { kind: 'plugin', name: plugin }, signal,
    { origin: seat.origin, ...(seat.runtime ? { skipRuntime: seat.runtime } : {}) })
  return answer.deny !== undefined ? { deny: String(answer.deny) } : { value: answer.value }
}

/**
 * The person changed a row of the menu (or picked a theme): the mods see it
 * first, then `write` runs with the value they left. Resolves with why the
 * row stays as it was, when a mod refused it (writeConfigRow).
 */
export async function changeConfigRow<T extends ConfigValue>(
  id: string, value: T, previous: ConfigValue, write: (value: T) => void, options?: readonly string[],
): Promise<string | undefined> {
  const names = Object.entries(MENU_VALUES[id] ?? {})
  const named = (shown: ConfigValue) => names.find(([menu]) => menu === shown)?.[1] ?? shown
  const answer = await raiseConfigSet({
    key: MENU_KEYS[id] ?? id, label: id, value: named(previous), provider: ENGINE, isLocked: false,
    kind: typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'text',
    ...(options ? { options: options.map(option => named(option) as string) } : {}),
    write: next => write((names.find(([, name]) => name === next)?.[0] ?? next) as T),
  }, named(value), { kind: 'composer' })
  return answer.deny === undefined ? undefined : String(answer.deny)
}
