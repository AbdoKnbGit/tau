/**
 * User-Agent string helpers.
 *
 * Kept dependency-free so SDK-bundled code (bridge, cli/transports) can
 * import without pulling in auth.ts and its transitive dependency tree.
 */

/** Tau's own name, for the Claude API. */
export function getTauUserAgent(): string {
  return `tau/${MACRO.VERSION}`
}

export function getClaudeCodeUserAgent(): string {
  return `claude-code/${MACRO.VERSION}`
}
