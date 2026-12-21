import type { StructuredPatchHunk } from 'diff';
import { resolve } from 'path';
import React, { useMemo } from 'react';
import { useIsInsideModal } from '../../context/modalContext.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { Box, Text } from '../../ink.js';
import { getCwd } from '../../utils/cwd.js';
import { readFileSafe } from '../../utils/file.js';
import { Divider } from '../design-system/Divider.js';
import { ScrollableDiff } from './ScrollableDiff.js';
type Props = {
  filePath: string;
  hunks: StructuredPatchHunk[];
  isLargeFile?: boolean;
  isBinary?: boolean;
  isTruncated?: boolean;
  isUntracked?: boolean;
  /** Rows the surrounding dialog takes (title, guide, gaps). The diff gets
   *  the rest of the screen, minus this view's own header. */
  reservedRows?: number;
};

/** A dialog's own lines when the caller does not say. */
const DEFAULT_RESERVED_ROWS = 10;
/** Outside a modal the dialog pane draws a padding row and a divider. */
const PANE_FRAME_ROWS = 2;

/**
 * Displays the diff content for a single file.
 * Uses the same rendered rows as StructuredDiff (word-level diffing, syntax
 * highlighting), inside a view that scrolls when the diff is taller than the
 * screen: ↑↓ j/k, PgUp/PgDn, g/G, n/p between changes, and the wheel.
 */
export function DiffDetailView({
  filePath,
  hunks,
  isLargeFile,
  isBinary,
  isTruncated,
  isUntracked,
  reservedRows = DEFAULT_RESERVED_ROWS
}: Props): React.ReactNode {
  const {
    columns,
    rows
  } = useTerminalSize();
  const insideModal = useIsInsideModal();
  const {
    firstLine,
    fileContent
  } = useMemo(() => {
    if (!filePath) return {
      firstLine: null,
      fileContent: undefined
    };
    const content = readFileSafe(resolve(getCwd(), filePath));
    return {
      firstLine: content?.split('\n')[0] ?? null,
      fileContent: content ?? undefined
    };
  }, [filePath]);
  if (isUntracked) {
    return <Box flexDirection="column" width="100%">
        <Box>
          <Text bold>{filePath}</Text>
          <Text dimColor> (untracked)</Text>
        </Box>
        <Divider padding={4} />
        <Box flexDirection="column">
          <Text dimColor italic>New file not yet staged.</Text>
          <Text dimColor italic>Run `git add {filePath}` to see line counts.</Text>
        </Box>
      </Box>;
  }
  if (isBinary) {
    return <Box flexDirection="column" width="100%">
        <Box><Text bold>{filePath}</Text></Box>
        <Divider padding={4} />
        <Box flexDirection="column">
          <Text dimColor italic>Binary file - cannot display diff</Text>
        </Box>
      </Box>;
  }
  if (isLargeFile) {
    return <Box flexDirection="column" width="100%">
        <Box><Text bold>{filePath}</Text></Box>
        <Divider padding={4} />
        <Box flexDirection="column">
          <Text dimColor italic>Large file - diff exceeds 1 MB limit</Text>
        </Box>
      </Box>;
  }
  // Header and divider above the diff, the truncation note below it.
  const ownRows = 2 + (isTruncated ? 1 : 0);
  const height = Math.max(3, rows - reservedRows - ownRows - (insideModal ? 0 : PANE_FRAME_ROWS));
  return <Box flexDirection="column" width="100%">
      <Box>
        <Text bold>{filePath}</Text>
        {isTruncated && <Text dimColor> (truncated)</Text>}
      </Box>
      <Divider padding={4} />
      {hunks.length === 0 ? <Text dimColor>No diff content</Text> : <ScrollableDiff filePath={filePath} hunks={hunks} firstLine={firstLine} fileContent={fileContent ?? null} width={columns - 2 - 2} height={height} isActive />}
      {isTruncated && <Text dimColor italic>… diff truncated (exceeded 400 line limit)</Text>}
    </Box>;
}
