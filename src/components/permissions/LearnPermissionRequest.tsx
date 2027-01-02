import * as React from 'react'
import { Box, Text } from '../../ink.js'
import { planLearned, sentenceOf } from '../../memdir/learned.js'
import { keepFromList } from '../../memdir/learnedCalls.js'
import { errorMessage } from '../../utils/errors.js'
import { Select } from '../CustomSelect/select.js'
import { PermissionDialog } from './PermissionDialog.js'
import type { PermissionRequestProps } from './PermissionRequest.js'

// The work goes on with each answer, so the model is told what the answer means.
const ONLY_HERE =
  'This holds only in this project. Save it as a memory of this project, and go on.'
const NO = 'Do not save this, here or anywhere else, and do not ask about it again. Go on.'

/** `/learn ask`: may this be saved for all projects? */
export function LearnPermissionRequest({
  toolUseConfirm,
  onDone,
  onReject,
  workerBadge,
}: PermissionRequestProps): React.ReactNode {
  // Read once: what is asked stays the same while the question is there.
  const [plan] = React.useState(() => {
    try {
      return planLearned(
        toolUseConfirm.input as Parameters<typeof planLearned>[0],
      )
    } catch (error) {
      return { problem: errorMessage(error) }
    }
  })
  const { added, removed } =
    'problem' in plan ? { added: [], removed: [] } : plan
  const refuse = (why: string): void => {
    keepFromList(toolUseConfirm.toolUseContext.queryTracking?.chainId)
    onDone()
    onReject()
    toolUseConfirm.onReject(why)
  }
  return (
    <PermissionDialog
      title={
        added.length > 0 || removed.length === 0
          ? 'Save this for all your projects?'
          : 'Remove this for all your projects?'
      }
      workerBadge={workerBadge}
    >
      <Box flexDirection="column" paddingX={1} marginBottom={1}>
        {'problem' in plan && <Text>{plan.problem}</Text>}
        {added.map(line => (
          <Text key={`+${line}`}>{sentenceOf(line)}</Text>
        ))}
        {removed.map(line => (
          <Text key={`-${line}`} dimColor>
            {added.length > 0 ? 'In place of: ' : ''}
            {sentenceOf(line)}
          </Text>
        ))}
      </Box>
      <Select
        options={[
          { label: 'Yes, for all projects', value: 'yes' },
          ...(added.length > 0
            ? [{ label: 'Only for this project', value: 'here' }]
            : []),
          { label: 'No', value: 'no' },
        ]}
        onCancel={() => refuse(NO)}
        onChange={(value: string) => {
          if (value === 'yes') {
            onDone()
            toolUseConfirm.onAllow(toolUseConfirm.input, [])
          } else {
            refuse(value === 'here' ? ONLY_HERE : NO)
          }
        }}
      />
    </PermissionDialog>
  )
}
