import {
  describeInvalidMcpServer,
  McpServerConfigSchema,
} from '../../services/mcp/types.js'
import { stripUnsupportedHooks } from '../../schemas/hooks.js'

/** `server`: the MCP server the issue is about, when it is about one. */
export type PluginHookIssue = { path: string; message: string; server?: string }

/**
 * A manifest with the parts Tau cannot use taken out and reported, so that one
 * of them does not cost the plugin everything else it declares.
 */
export function preparePluginManifest(
  value: unknown,
  onIssue: (issue: PluginHookIssue) => void,
): unknown {
  return preparePluginManifestServers(
    preparePluginManifestHooks(value, onIssue),
    onIssue,
  )
}

function preparePluginManifestServers(
  value: unknown,
  onIssue: (issue: PluginHookIssue) => void,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const raw = value as Record<string, unknown>
  const { mcpServers } = raw
  if (!mcpServers || typeof mcpServers !== 'object') return raw
  const keep = (servers: unknown, prefix: string): unknown => {
    if (!servers || typeof servers !== 'object' || Array.isArray(servers))
      return servers
    return Object.fromEntries(
      Object.entries(servers).filter(([server, config]) => {
        if (McpServerConfigSchema().safeParse(config).success) return true
        onIssue({
          path: `${prefix}.${server}`,
          message: describeInvalidMcpServer(config),
          server,
        })
        return false
      }),
    )
  }
  return {
    ...raw,
    mcpServers: Array.isArray(mcpServers)
      ? mcpServers.map((servers, index) => keep(servers, `mcpServers[${index}]`))
      : keep(mcpServers, 'mcpServers'),
  }
}

/** Apply the same forward-compatibility rules to inline manifest hooks. */
export function preparePluginManifestHooks(
  value: unknown,
  onUnsupported: (issue: PluginHookIssue) => void,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const raw = value as Record<string, unknown>
  if (!('hooks' in raw)) return raw
  const filter = (hooks: unknown, prefix: string) =>
    typeof hooks === 'string'
      ? hooks
      : stripUnsupportedHooks(hooks, (path, message) =>
          onUnsupported({ path: `${prefix}.${path}`, message }),
        )
  return {
    ...raw,
    hooks: Array.isArray(raw.hooks)
      ? raw.hooks.map((hooks, index) => filter(hooks, `hooks[${index}]`))
      : filter(raw.hooks, 'hooks'),
  }
}

/**
 * Keep independent declarative hooks usable when a plugin also declares a newer
 * extension. Never import modules while discovering or validating plugins.
 */
export function preparePluginHookFile(
  value: unknown,
  onUnsupported: (issue: PluginHookIssue) => void,
  supportsModules = false,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const raw = value as Record<string, unknown>
  if ('modules' in raw && !supportsModules) {
    onUnsupported({
      path: 'modules',
      message:
        'This plugin uses hook modules (hooks.json "modules"), which this version of Tau does not support. ' +
        'Its JavaScript/TypeScript mod hooks will not run. Declarative hooks in the same file are still loaded. ' +
        'Use a plugin version with declarative hooks or a host that supports the Claude Code mod runtime.',
    })
  }
  return {
    ...raw,
    hooks: stripUnsupportedHooks(
      // Module-only files have no classic hooks. Missing or malformed hooks in
      // other files must still produce the normal validation error.
      raw.hooks === undefined && 'modules' in raw ? {} : raw.hooks,
      (path, message) => onUnsupported({ path: `hooks.${path}`, message }),
    ),
  }
}
