import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs';
import React, { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useScrollClaim } from '../../hooks/useScrollClaim.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { Box, Text, useInput } from '../../ink.js';
import type { ScrollBoxHandle } from '../../ink/components/ScrollBox.js';
import { useKeybindings } from '../../keybindings/useKeybinding.js';
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js';
import { findToolByName, type Tools } from '../../Tool.js';
import type { Message } from '../../types/message.js';
import { isFullscreenEnvEnabled, isMouseClicksDisabled } from '../../utils/fullscreen.js';
import { plural } from '../../utils/stringUtils.js';
import { buildNavigatorItems, buildNavigatorTurns, type NavigatorItem, type NavigatorTurn } from '../../utils/transcriptNavigator.js';
import { ScrollableDiff } from '../diff/ScrollableDiff.js';

/** Where the navigator is. A null turn means the latest one, a null item the
 *  last one in the turn: Ctrl+O opens on what just happened. */
export type NavigatorView = {
  level: 'turns' | 'turn' | 'item';
  turn: number | null;
  item: number | null;
};

/** Rows above the list: the path line and a gap. */
const HEADER_ROWS = 2;

type Props = {
  /** The transcript as the full page shows it (frozen while open). */
  messages: Message[];
  view: NavigatorView;
  onView: (view: NavigatorView) => void;
  /** One step back, the same as Esc. */
  onBack: () => void;
  tools: Tools;
  /** Draws an item's messages the way the full transcript does. */
  renderMessages: (messages: Message[], options: {
    showThinking: boolean;
  }) => React.ReactNode;
  /** The fullscreen scroll area, absent when fullscreen is off. */
  scrollRef?: RefObject<ScrollBoxHandle | null>;
};

/**
 * Ctrl+O's first screen: the conversation as a list of the messages you
 * sent, each opening to what happened for it (thinking, text, each tool call
 * with its result), each of those opening in full. Edits open as a diff that
 * scrolls on its own. Only reads the transcript: nothing is sent or changed.
 */
export function TranscriptNavigator({
  messages,
  view,
  onView,
  onBack,
  tools,
  renderMessages,
  scrollRef
}: Props): React.ReactNode {
  const {
    columns,
    rows
  } = useTerminalSize();
  const turns = useMemo(() => buildNavigatorTurns(messages), [messages]);
  const turnIndex = clampIndex(view.turn ?? turns.length - 1, turns.length);
  const turn: NavigatorTurn | undefined = turns[turnIndex];
  const items = useMemo(() => turn ? buildNavigatorItems(turn) : [], [turn]);
  const itemIndex = clampIndex(view.item ?? items.length - 1, items.length);
  const item: NavigatorItem | undefined = items[itemIndex];
  const level = turns.length === 0 ? 'turns' : view.level === 'item' && !item ? 'turn' : view.level;
  // Keep the stored level on what shows (an empty conversation, an item
  // that is gone), so Esc steps back from where the user really is.
  useLayoutEffect(() => {
    if (level !== view.level) onView({
      ...view,
      level
    });
  }, [level, view, onView]);

  // The rows the fullscreen scroll area shows; without fullscreen, the
  // terminal less the key guide and a spare row.
  const [viewportRows, setViewportRows] = useState(Math.max(4, rows - 3));
  useLayoutEffect(() => {
    const measured = scrollRef?.current?.getViewportHeight();
    const next = measured && measured > 0 ? measured : Math.max(4, rows - 3);
    if (next !== viewportRows) setViewportRows(next);
  });
  // A list fits the screen and starts at the top; an item starts at its top.
  // The full transcript's list pins the shared scroll area to the rows it had
  // mounted and leaves that pin behind when it goes; scrolled up there, the
  // navigator's rows would sit outside the pin and show a blank page.
  useLayoutEffect(() => {
    const reset = (): void => {
      const box = scrollRef?.current;
      if (!box) return;
      box.setClampBounds(undefined, undefined);
      box.scrollTo(0);
    };
    reset();
    // Coming back from the full transcript, that list's last pin and the
    // scroll area's handle settle in this same commit, after this effect:
    // reset again once the commit is done.
    const timer = setTimeout(reset, 0);
    return () => clearTimeout(timer);
  }, [scrollRef, level, turnIndex, itemIndex]);
  const listRows = Math.max(1, viewportRows - HEADER_ROWS);
  const clickable = isFullscreenEnvEnabled() && !isMouseClicksDisabled();
  const isList = level === 'turns' || level === 'turn';
  const openTurn = (index: number): void => onView({
    level: 'turn',
    turn: index,
    item: null
  });
  const openItem = (index: number): void => onView({
    level: 'item',
    turn: turnIndex,
    item: index
  });
  const select = (index: number): void => {
    if (level === 'turns') onView({
      level: 'turns',
      turn: clampIndex(index, turns.length),
      item: null
    });else onView({
      level: 'turn',
      turn: turnIndex,
      item: clampIndex(index, items.length)
    });
  };
  const selected = level === 'turns' ? turnIndex : itemIndex;
  const count = level === 'turns' ? turns.length : items.length;
  const openSelected = (): void => {
    if (level === 'turns') {
      if (turns.length > 0) openTurn(turnIndex);
    } else if (items.length > 0) openItem(itemIndex);
  };
  useScrollClaim(isList);
  useKeybindings({
    'scroll:lineUp': () => select(selected - 1),
    'scroll:lineDown': () => select(selected + 1),
    'scroll:pageUp': () => select(selected - Math.max(1, listRows - 1)),
    'scroll:pageDown': () => select(selected + Math.max(1, listRows - 1)),
    'scroll:top': () => select(0),
    'scroll:bottom': () => select(count - 1)
  }, {
    context: 'Scroll',
    isActive: isList
  });
  useInput((input, key, event) => {
    if (key.ctrl || key.meta) return;
    let handled = true;
    if (isList) {
      if (key.upArrow || input === 'k') select(selected - 1);else if (key.downArrow || input === 'j') select(selected + 1);else if (key.pageUp || input === 'b') select(selected - Math.max(1, listRows - 1));else if (key.pageDown || input === ' ') select(selected + Math.max(1, listRows - 1));else if (key.home || input === 'g' && !key.shift) select(0);else if (key.end || input === 'G' || input === 'g' && key.shift) select(count - 1);else if (key.return || key.rightArrow || input === 'l') openSelected();else if (key.leftArrow || input === 'h') onBack();else handled = false;
    } else if (key.leftArrow || input === 'h') onBack();else handled = false;
    if (handled) event.stopImmediatePropagation();
  });
  if (turns.length === 0) {
    return <Box flexDirection="column">
        <Text bold>Conversation</Text>
        <Text dimColor>Nothing to show yet. Send a message first.</Text>
      </Box>;
  }
  if (level === 'turns') {
    return <Box flexDirection="column" width="100%">
        <Text bold wrap="truncate-end">Conversation · {turns.length} {plural(turns.length, 'message')}</Text>
        <Text> </Text>
        <ListWindow rows={listRows} selected={turnIndex} count={turns.length} renderRow={index => <TurnRow key={turns[index]!.number} turn={turns[index]!} selected={index === turnIndex} onClick={clickable ? () => openTurn(index) : undefined} />} />
      </Box>;
  }
  const turnPath = `${turn!.number}. ${turn!.title}`;
  if (level === 'turn') {
    return <Box flexDirection="column" width="100%">
        <Text bold wrap="truncate-end">Conversation › {turnPath}</Text>
        <Text> </Text>
        <ListWindow rows={listRows} selected={itemIndex} count={items.length} renderRow={index => <ItemRow key={items[index]!.key} item={items[index]!} tools={tools} selected={index === itemIndex} onClick={clickable ? () => openItem(index) : undefined} />} />
      </Box>;
  }
  const open = item!;
  const label = itemLabel(open, tools);
  if (open.kind === 'tool' && open.change && open.change.hunks.length > 0) {
    const change = open.change;
    return <Box flexDirection="column" width="100%">
        <Text bold wrap="truncate-end">
          {turn!.number}. › {label} <Text color="diffAddedWord">+{change.added}</Text> <Text color="diffRemovedWord">−{change.removed}</Text>
        </Text>
        <Text> </Text>
        <ScrollableDiff filePath={change.filePath} hunks={change.hunks} width={columns - 2} height={listRows} isActive />
      </Box>;
  }
  return <Box flexDirection="column" width="100%">
      <Text bold wrap="truncate-end">{turn!.number}. › {label}</Text>
      {renderMessages(open.messages, {
      showThinking: open.kind === 'thinking'
    })}
    </Box>;
}

/** The navigator's key guide, shown where the full transcript shows its own. */
export function TranscriptNavigatorFooter({
  level
}: {
  level: NavigatorView['level'];
}): React.ReactNode {
  const toggle = useShortcutDisplay('app:toggleTranscript', 'Global', 'ctrl+o');
  const open = isFullscreenEnvEnabled() && !isMouseClicksDisabled() ? 'Enter or click open' : 'Enter open';
  const text = level === 'turns' ? `↑↓ move · ${open} · Esc close · ${toggle} full transcript` : level === 'turn' ? `↑↓ move · ${open} · Esc all messages · ${toggle} full transcript` : '↑↓ PgUp PgDn scroll · Esc back';
  return <Text dimColor wrap="truncate-end">{text}</Text>;
}

/** Rows of a list that fit, keeping the selected one in view. */
function ListWindow({
  rows,
  selected,
  count,
  renderRow
}: {
  rows: number;
  selected: number;
  count: number;
  renderRow: (index: number) => React.ReactNode;
}): React.ReactNode {
  const start = useRef(0);
  const visible = Math.max(1, rows);
  // Move the window only as far as needed to show the selection.
  let first = Math.min(start.current, Math.max(0, count - visible));
  if (selected < first) first = selected;
  if (selected >= first + visible) first = selected - visible + 1;
  first = Math.max(0, first);
  start.current = first;
  const out: React.ReactNode[] = [];
  for (let index = first; index < Math.min(count, first + visible); index++) out.push(renderRow(index));
  return <Box flexDirection="column">{out}</Box>;
}

function TurnRow({
  turn,
  selected,
  onClick
}: {
  turn: NavigatorTurn;
  selected: boolean;
  onClick?: () => void;
}): React.ReactNode {
  const {
    files,
    added,
    removed
  } = turn.changes;
  return <Box flexDirection="row" width="100%" onClick={onClick}>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end" bold={selected} italic={turn.kind === 'summary'} dimColor={turn.kind === 'summary' && !selected}>
          <Text color={selected ? 'suggestion' : undefined}>{selected ? '❯ ' : '  '}</Text>
          {turn.compactedBefore ? '⋯ ' : ''}
          {turn.number}. {turn.title}
        </Text>
      </Box>
      {files > 0 && <Box flexShrink={0}>
          <Text dimColor> {files} {plural(files, 'file')} </Text>
          {added > 0 && <Text color="diffAddedWord">+{added}</Text>}
          {added > 0 && removed > 0 && <Text> </Text>}
          {removed > 0 && <Text color="diffRemovedWord">−{removed}</Text>}
        </Box>}
    </Box>;
}

function ItemRow({
  item,
  tools,
  selected,
  onClick
}: {
  item: NavigatorItem;
  tools: Tools;
  selected: boolean;
  onClick?: () => void;
}): React.ReactNode {
  const change = item.kind === 'tool' ? item.change : null;
  return <Box flexDirection="row" width="100%" onClick={onClick}>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end" bold={selected} dimColor={!selected && (item.kind === 'thinking' || item.kind === 'notice')}>
          <Text color={selected ? 'suggestion' : undefined}>{selected ? '❯ ' : '  '}</Text>
          {itemMark(item)} {itemLabel(item, tools)}
        </Text>
      </Box>
      {change && <Box flexShrink={0}>
          <Text> </Text>
          {change.added > 0 && <Text color="diffAddedWord">+{change.added}</Text>}
          {change.added > 0 && change.removed > 0 && <Text> </Text>}
          {change.removed > 0 && <Text color="diffRemovedWord">−{change.removed}</Text>}
        </Box>}
    </Box>;
}

function itemMark(item: NavigatorItem): string {
  switch (item.kind) {
    case 'prompt':
      return '❯';
    case 'thinking':
      return '∴';
    case 'text':
      return '⏺';
    case 'notice':
      return '↳';
    case 'tool':
      return item.isError ? '✗' : item.isResolved ? '●' : '…';
  }
}

function itemLabel(item: NavigatorItem, tools: Tools): string {
  switch (item.kind) {
    case 'prompt':
      return item.images > 0 ? `${item.title} · ${item.images} ${plural(item.images, 'image')}` : item.title;
    case 'thinking':
      return item.redacted ? 'Thinking (redacted)' : `Thinking · ${item.lines} ${plural(item.lines, 'line')}`;
    case 'text':
      return item.lines > 1 ? `${item.preview} · ${item.lines} lines` : item.preview;
    case 'notice':
      return item.text;
    case 'tool':
      return toolLabel(item.toolUse, tools);
  }
}

/** `Name(summary)` the way the chat names a tool call, as plain text. */
function toolLabel(toolUse: ToolUseBlock, tools: Tools): string {
  const tool = findToolByName(tools, toolUse.name);
  if (!tool) return toolUse.name;
  const parsed = tool.inputSchema.safeParse(toolUse.input);
  const input = (parsed.success ? parsed.data : toolUse.input) as never;
  let name = toolUse.name;
  let summary: string | null = null;
  try {
    name = tool.userFacingName(input) || toolUse.name;
  } catch {
    // A partial input can trip a tool's own naming; its plain name will do.
  }
  try {
    summary = tool.getToolUseSummary?.(input) ?? null;
  } catch {
    summary = null;
  }
  return summary ? `${name}(${summary.replace(/\s+/g, ' ').trim()})` : name;
}

function clampIndex(index: number, count: number): number {
  return count <= 0 ? 0 : Math.max(0, Math.min(count - 1, index));
}
