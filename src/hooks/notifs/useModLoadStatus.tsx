import * as React from 'react';
import { useEffect, useSyncExternalStore } from 'react';
import { getIsRemoteMode } from '../../bootstrap/state.js';
import { useNotifications } from '../../context/notifications.js';
import { Text } from '../../ink.js';
import { getModFailures, subscribeModIssues } from '../../utils/plugins/mods/issues.js';
import { plural } from '../../utils/stringUtils.js';

/**
 * Says at the prompt that a mod did not load. Its commands, panes and keys
 * are missing then, and nothing else on screen would tell why.
 */
export function useModLoadStatus(): void {
  const { addNotification } = useNotifications();
  const failures = useSyncExternalStore(subscribeModIssues, getModFailures);
  useEffect(() => {
    const failed = new Set(failures.map(failure => failure.source)).size;
    if (!failed || getIsRemoteMode()) return;
    addNotification({
      key: 'mods-failed',
      jsx: <><Text color="error">{failed} {plural(failed, 'mod')} did not load</Text><Text dimColor> · /plugin</Text></>,
      priority: 'medium',
    });
  }, [addNotification, failures]);
}
