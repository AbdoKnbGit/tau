import React from 'react'
import { Box, Text } from '../../ink.js'
import { getDroppedMcpTools } from '../../services/mcp/toolGuard.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'

const SHOWN = 5

/** Why a server is not connected, and the tools of it no model API takes. */
export function ServerIssues({
  client,
}: {
  client: MCPServerConnection
}): React.ReactNode {
  const error = client.type === 'failed' ? client.error : undefined
  const dropped = client.type === 'connected' ? getDroppedMcpTools(client.name) : []
  if (!error && !dropped.length) return null
  return (
    <>
      {error ? (
        <Box>
          <Box flexShrink={0}>
            <Text bold>Problem: </Text>
          </Box>
          <Text color="error">{error}</Text>
        </Box>
      ) : null}
      {dropped.length ? (
        <Box>
          <Box flexShrink={0}>
            <Text bold>Left out: </Text>
          </Box>
          <Box flexDirection="column">
            {dropped.slice(0, SHOWN).map(tool => (
              <Text key={tool.name} color="warning">
                {tool.name} — {tool.reason}
              </Text>
            ))}
            {dropped.length > SHOWN ? (
              <Text dimColor>and {dropped.length - SHOWN} more</Text>
            ) : null}
          </Box>
        </Box>
      ) : null}
    </>
  )
}
