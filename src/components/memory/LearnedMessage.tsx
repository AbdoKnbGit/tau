import * as React from 'react'
import { Box, Text } from '../../ink.js'
import { MessageResponse } from '../MessageResponse.js'

/** What `/learn` saved, in the conversation in which it happened. */
export function LearnedMessage({
  added,
  removed,
  similar = [],
}: {
  added: string[]
  removed: string[]
  similar?: string[]
}): React.ReactNode {
  if (added.length + removed.length === 0) {
    return (
      <MessageResponse>
        <Box flexDirection="column">
          {similar.length === 0 && <Text dimColor>Already there</Text>}
          {similar.map(line => (
            <Text key={line} dimColor>
              Similar line in {line}
            </Text>
          ))}
        </Box>
      </MessageResponse>
    )
  }
  return (
    <MessageResponse>
      <Box flexDirection="column">
        {added.map(sentence => (
          <Text key={`+${sentence}`}>{sentence}</Text>
        ))}
        {removed.map(sentence => (
          <Text key={`-${sentence}`} dimColor>
            No longer: {sentence}
          </Text>
        ))}
        <Text dimColor>/learn undo takes this back</Text>
      </Box>
    </MessageResponse>
  )
}
