import type { StructuredPatchHunk } from 'diff';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useScrollClaim } from '../../hooks/useScrollClaim.js';
import { useSettings } from '../../hooks/useSettings.js';
import { Box, NoSelect, RawAnsi, Text, useInput, useTheme } from '../../ink.js';
import { stringWidth } from '../../ink/stringWidth.js';
import { isXtermJs } from '../../ink/terminal.js';
import { wrapAnsi } from '../../ink/wrapAnsi.js';
import { useKeybindings } from '../../keybindings/useKeybinding.js';
import type { ThemeName } from '../../utils/theme.js';
import { color } from '../design-system/color.js';
import { computeWheelStep, initWheelAccel, readScrollSpeedBase, type WheelAccelState } from '../ScrollKeybindingHandler.js';
import { type RenderedHunkRows, renderHunkRows } from '../StructuredDiff.js';

type Props = {
  filePath: string;
  hunks: StructuredPatchHunk[];
  /** Columns for the diff rows. */
  width: number;
  /** Rows the view may take, its position line included; it never grows past them. */
  height: number;
  /** Takes the scroll keys, the wheel and n/p while true. */
  isActive: boolean;
  firstLine?: string | null;
  fileContent?: string | null;
};

/** A diff that scrolls inside a fixed number of rows. Only the rows on screen
 *  are drawn, from the same rendered rows the chat's diffs use, so a large
 *  diff opens and scrolls like a small one. Keys: ↑↓ or j/k a row, PgUp/PgDn
 *  (space, b) a page, g/G or Home/End the ends, n/p the next or previous
 *  change, and the wheel. */
export function ScrollableDiff({
  filePath,
  hunks,
  width,
  height,
  isActive,
  firstLine = null,
  fileContent = null
}: Props): React.ReactNode {
  const [theme] = useTheme();
  const highlightingOff = useSettings().syntaxHighlightingDisabled ?? false;
  const rowWidth = Math.max(8, Math.floor(width));
  const segments = useMemo(() => hunks.map(hunk => (highlightingOff ? null : renderHunkRows(hunk, firstLine, filePath, fileContent, theme, rowWidth, false)) ?? plainHunkRows(hunk, rowWidth, theme)), [hunks, firstLine, filePath, fileContent, theme, rowWidth, highlightingOff]);
  const starts = useMemo(() => {
    let at = 0;
    return segments.map(segment => {
      const start = at;
      at += segment.lines.length;
      return start;
    });
  }, [segments]);
  const total = segments.reduce((sum, segment) => sum + segment.lines.length, 0);
  const rows = Math.max(1, Math.floor(height));
  const scrolls = total > rows;
  // One row goes to the position line while the diff scrolls.
  const viewport = scrolls ? Math.max(1, rows - 1) : total;
  const maxOffset = Math.max(0, total - viewport);
  const [storedOffset, setOffset] = useState(0);
  const offset = Math.min(storedOffset, maxOffset);
  // A resize or another file can leave the stored offset past the end.
  useEffect(() => {
    if (storedOffset > maxOffset) setOffset(maxOffset);
  }, [storedOffset, maxOffset]);
  // A new diff starts at its top.
  useEffect(() => {
    setOffset(0);
  }, [hunks]);
  useScrollClaim(isActive);
  const wheelAccel = useRef<WheelAccelState | null>(null);
  const moveBy = (delta: number): void => setOffset(previous => clamp(Math.min(previous, maxOffset) + delta, maxOffset));
  const moveTo = (row: number): void => setOffset(clamp(row, maxOffset));
  const page = Math.max(1, viewport - 1);
  const jumpToChange = (direction: 1 | -1): void => {
    const target = direction > 0 ? starts.find(start => start > offset) : [...starts].reverse().find(start => start < offset);
    if (target !== undefined) moveTo(target);
  };
  const wheel = (direction: 1 | -1): false | void => {
    if (!scrolls) return false;
    wheelAccel.current ??= initWheelAccel(isXtermJs(), readScrollSpeedBase());
    const step = computeWheelStep(wheelAccel.current, direction, performance.now());
    if (step > 0) moveBy(direction * step);
  };
  useKeybindings({
    'scroll:lineUp': () => wheel(-1),
    'scroll:lineDown': () => wheel(1),
    'scroll:pageUp': () => moveBy(-page),
    'scroll:pageDown': () => moveBy(page),
    'scroll:top': () => moveTo(0),
    'scroll:bottom': () => moveTo(maxOffset)
  }, {
    context: 'Scroll',
    isActive
  });
  useInput((input, key, event) => {
    if (key.ctrl || key.meta) return;
    let handled = true;
    if (key.upArrow || input === 'k') moveBy(-1);else if (key.downArrow || input === 'j') moveBy(1);else if (key.pageUp || input === 'b') moveBy(-page);else if (key.pageDown || input === ' ') moveBy(page);else if (key.home || input === 'g' && !key.shift) moveTo(0);else if (key.end || input === 'G' || input === 'g' && key.shift) moveTo(maxOffset);else if (input === 'n') jumpToChange(1);else if (input === 'p' || input === 'N') jumpToChange(-1);else handled = false;
    if (handled) event.stopImmediatePropagation();
  }, {
    isActive
  });
  const end = offset + viewport;
  const pieces: React.ReactNode[] = [];
  segments.forEach((segment, index) => {
    const start = starts[index]!;
    const from = Math.max(offset, start) - start;
    const to = Math.min(end, start + segment.lines.length) - start;
    if (to <= from) return;
    pieces.push(<HunkRows key={index} segment={segment} from={from} to={to} width={rowWidth} />);
  });
  return <Box flexDirection="column" flexShrink={0}>
      {pieces}
      {scrolls && <Text dimColor wrap="truncate-end">
          rows {offset + 1}–{Math.min(total, end)} of {total} · ↑↓ scroll · PgUp/PgDn page · g/G top/bottom{starts.length > 1 ? ' · n/p next/prev change' : ''}
        </Text>}
    </Box>;
}

function HunkRows({
  segment,
  from,
  to,
  width
}: {
  segment: RenderedHunkRows;
  from: number;
  to: number;
  width: number;
}): React.ReactNode {
  const {
    gutterWidth,
    gutters,
    contents,
    lines
  } = segment;
  if (gutterWidth > 0 && gutters && contents) {
    return <Box flexDirection="row">
        <NoSelect fromLeftEdge>
          <RawAnsi lines={gutters.slice(from, to)} width={gutterWidth} />
        </NoSelect>
        <RawAnsi lines={contents.slice(from, to)} width={Math.max(1, width - gutterWidth)} />
      </Box>;
  }
  return <Box>
      <RawAnsi lines={lines.slice(from, to)} width={width} />
    </Box>;
}

function clamp(row: number, max: number): number {
  return Math.max(0, Math.min(max, row));
}

/** Rows for a hunk when syntax highlighting is off: line numbers, +/- marks
 *  and the theme's diff backgrounds, wrapped to `width`. */
function plainHunkRows(hunk: StructuredPatchHunk, width: number, theme: ThemeName): RenderedHunkRows {
  const lastLine = Math.max(hunk.oldStart + hunk.oldLines - 1, hunk.newStart + hunk.newLines - 1, 1);
  const digits = String(lastLine).length;
  const gutterWidth = digits + 3;
  const contentWidth = Math.max(1, width - gutterWidth);
  const added = color('diffAdded', theme, 'background');
  const removed = color('diffRemoved', theme, 'background');
  const gutters: string[] = [];
  const contents: string[] = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const raw of hunk.lines) {
    const marker = raw[0] ?? ' ';
    const text = raw.slice(1).replace(/\t/g, '  ');
    if (marker === '\\') {
      gutters.push(' '.repeat(gutterWidth));
      contents.push(text.slice(0, contentWidth));
      continue;
    }
    let number: number;
    if (marker === '-') number = oldLine++;else if (marker === '+') number = newLine++;else {
      number = newLine++;
      oldLine++;
    }
    const paint = marker === '+' ? added : marker === '-' ? removed : (part: string) => part;
    const parts = wrapAnsi(text.length > 0 ? text : ' ', contentWidth, {
      hard: true,
      trim: false
    }).split('\n');
    parts.forEach((part, partIndex) => {
      gutters.push(partIndex === 0 ? `${marker} ${String(number).padStart(digits)} ` : ' '.repeat(gutterWidth));
      contents.push(paint(part + ' '.repeat(Math.max(0, contentWidth - stringWidth(part)))));
    });
  }
  return {
    lines: gutters.map((gutter, index) => gutter + contents[index]),
    gutterWidth,
    gutters,
    contents
  };
}
