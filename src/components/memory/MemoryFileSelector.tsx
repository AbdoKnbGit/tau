import { feature } from 'bun:bundle';
import chalk from 'chalk';
import { existsSync } from 'fs';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import * as React from 'react';
import { use, useState } from 'react';
import { getOriginalCwd } from '../../bootstrap/state.js';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { Box, Text } from '../../ink.js';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { notesListFill } from '../../memdir/cleanUpNotes.js';
import { getLearnedPath, learnMode } from '../../memdir/learned.js';
import { getAutoMemPath, isAutoMemoryEnabled } from '../../memdir/paths.js';
import { logEvent } from '../../services/analytics/index.js';
import { useAppState } from '../../state/AppState.js';
import { getAgentMemoryDir } from '../../tools/AgentTool/agentMemory.js';
import { openPath } from '../../utils/browser.js';
import { getMemoryFiles, type MemoryFileInfo } from '../../utils/claudemd.js';
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js';
import { getDisplayPath } from '../../utils/file.js';
import { truncatePathMiddle } from '../../utils/format.js';
import { projectIsInGitRepo } from '../../utils/memory/versions.js';
import { updateSettingsForSource } from '../../utils/settings/settings.js';
import { type OptionWithDescription, Select } from '../CustomSelect/index.js';
import { ListItem } from '../design-system/ListItem.js';

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM') ? require('../../memdir/teamMemPaths.js') as typeof import('../../memdir/teamMemPaths.js') : null;
/* eslint-enable @typescript-eslint/no-require-imports */

interface ExtendedMemoryFileInfo extends MemoryFileInfo {
  isNested?: boolean;
  exists: boolean;
}

// Remember last selected path
let lastSelectedPath: string | undefined;
const OPEN_FOLDER_PREFIX = '__open_folder__';
export const CLEAN_UP_NOTES = '__clean_up_notes__';
export const LEARNED_FOR_ALL = '__learned_for_all__';
/** Of a longer path the middle is left out, so that there is room beside it. */
const MAX_PATH_WIDTH = 40;
type Props = {
  onSelect: (path: string) => void;
  onCancel: () => void;
};

/** The instruction files, in the order in which they are read. */
function fileOptions(loaded: MemoryFileInfo[]): OptionWithDescription[] {
  const userMemoryPath = join(getClaudeConfigHomeDir(), 'CLAUDE.md');
  const projectMemoryPath = join(getOriginalCwd(), 'CLAUDE.md');
  // What /learn keeps has an option of its own.
  const learnedPath = isAutoMemoryEnabled() ? getLearnedPath() : undefined;
  const files: ExtendedMemoryFileInfo[] = loaded.filter(f => f.type !== 'AutoMem' && f.type !== 'TeamMem' && f.path !== learnedPath).map(f => ({
    ...f,
    exists: true
  }));
  for (const [path, type] of [[userMemoryPath, 'User'], [projectMemoryPath, 'Project']] as const) {
    if (!loaded.some(f => f.path === path)) {
      files.push({
        path,
        type,
        content: '',
        // An empty one is not loaded.
        exists: existsSync(path)
      });
    }
  }
  const isGit = projectIsInGitRepo(getOriginalCwd());
  const depths = new Map<string, number>();
  return files.map(file => {
    const displayPath = truncatePathMiddle(getDisplayPath(file.path), MAX_PATH_WIDTH);
    const depth = file.parent ? (depths.get(file.parent) ?? 0) + 1 : 0;
    depths.set(file.path, depth);
    const isUserFile = file.type === 'User' && !file.isNested && file.path === userMemoryPath;
    const isProjectFile = file.type === 'Project' && !file.isNested && file.path === projectMemoryPath;
    let label: string;
    if (isUserFile) {
      label = 'User memory';
    } else if (isProjectFile) {
      label = 'Project memory';
    } else if (depth > 0) {
      label = `${'  '.repeat(depth - 1)}L ${displayPath}${file.exists ? '' : ' (new)'}`;
    } else {
      label = displayPath;
    }
    const state = file.exists ? displayPath : 'no file yet';
    let description = '';
    if (isUserFile) {
      description = `by you · all projects · ${state}`;
    } else if (isProjectFile) {
      description = `by you · this project${isGit ? ', in git' : ''} · ${state}`;
    } else if (file.parent) {
      description = '@-imported';
    } else if (file.isNested) {
      description = 'dynamically loaded';
    } else if (file.type === 'User') {
      description = 'by you · all projects';
    }
    return {
      label,
      value: file.path,
      description
    };
  });
}

export function MemoryFileSelector({
  onSelect,
  onCancel
}: Props): React.ReactNode {
  const options = fileOptions(use(getMemoryFiles()));
  const agentDefinitions = useAppState(s => s.agentDefinitions);
  const [notesFill] = useState(() => notesListFill(getAutoMemPath()));
  const [autoMemoryOn, setAutoMemoryOn] = useState(isAutoMemoryEnabled);
  const [isToggleFocused, setToggleFocused] = useState(false);
  if (isAutoMemoryEnabled()) {
    options.push({
      label: 'Learned for all projects',
      value: LEARNED_FOR_ALL,
      description: `by Tau · all projects · /learn is ${learnMode() ?? 'off'}`
    }, {
      label: 'Open auto-memory folder',
      value: `${OPEN_FOLDER_PREFIX}${getAutoMemPath()}`,
      description: 'by Tau · this project'
    });
    if (notesFill !== undefined) {
      options.push({
        label: 'Clean up old notes',
        value: CLEAN_UP_NOTES,
        description: `their list is ${Math.round(notesFill * 100)}% full`
      });
    }
    if (feature('TEAMMEM') && teamMemPaths!.isTeamMemoryEnabled()) {
      options.push({
        label: 'Open team memory folder',
        value: `${OPEN_FOLDER_PREFIX}${teamMemPaths!.getTeamMemPath()}`,
        description: ''
      });
    }
    for (const agent of agentDefinitions.activeAgents) {
      if (agent.memory) {
        options.push({
          label: `Open ${chalk.bold(agent.agentType)} agent memory`,
          value: `${OPEN_FOLDER_PREFIX}${getAgentMemoryDir(agent.agentType, agent.memory)}`,
          description: `${agent.memory} scope`
        });
      }
    }
  }
  const initialPath = lastSelectedPath && options.some(option => option.value === lastSelectedPath) ? lastSelectedPath : options[0]?.value || '';
  function toggleAutoMemory(): void {
    const enabled = !autoMemoryOn;
    updateSettingsForSource('userSettings', {
      autoMemoryEnabled: enabled
    });
    setAutoMemoryOn(enabled);
    logEvent('tengu_auto_memory_toggled', {
      enabled
    });
  }
  useExitOnCtrlCDWithKeybindings();
  useKeybinding('confirm:no', onCancel, {
    context: 'Confirmation'
  });
  useKeybinding('confirm:yes', toggleAutoMemory, {
    context: 'Confirmation',
    isActive: isToggleFocused
  });
  useKeybinding('select:next', () => setToggleFocused(false), {
    context: 'Select',
    isActive: isToggleFocused
  });
  return <Box flexDirection="column" width="100%">
      <Box flexDirection="column" marginBottom={1}>
        <ListItem isFocused={isToggleFocused}>
          <Text>Auto-memory: {autoMemoryOn ? 'on' : 'off'}</Text>
        </ListItem>
      </Box>
      <Select defaultFocusValue={initialPath} options={options} isDisabled={isToggleFocused} onChange={value => {
      if (value.startsWith(OPEN_FOLDER_PREFIX)) {
        const folderPath = value.slice(OPEN_FOLDER_PREFIX.length);
        void mkdir(folderPath, {
          recursive: true
        }).catch(() => {}).then(() => openPath(folderPath));
        return;
      }
      lastSelectedPath = value;
      onSelect(value);
    }} onCancel={onCancel} onUpFromFirstItem={() => setToggleFocused(true)} />
    </Box>;
}
