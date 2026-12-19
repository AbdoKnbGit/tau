import * as React from 'react';
import { asAgentId } from '../../types/ids.js';
import type { Message } from '../../types/message.js';
import { agentChangeMessages } from '../../utils/agentConversations.js';
import { getAgentTranscript } from '../../utils/sessionStorage.js';
import { DiffDialog } from '../diff/DiffDialog.js';
type Props = {
  agentId: string;
  /** How the agent is named in the title, e.g. "@reader". */
  label: string;
  onDone: () => void;
};

/**
 * One subagent's file changes, turn by turn (its prompt, then each
 * follow-up), read from its saved conversation. Only edits its own file
 * tools made are listed; the dialog says that shell changes are not.
 */
export function AgentChangesDialog({
  agentId,
  label,
  onDone
}: Props): React.ReactNode {
  const [messages, setMessages] = React.useState<Message[] | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    getAgentTranscript(asAgentId(agentId)).then(transcript => {
      if (!cancelled) setMessages(agentChangeMessages(transcript?.messages ?? []));
    }, () => {
      if (!cancelled) setMessages([]);
    });
    return () => {
      cancelled = true;
    };
  }, [agentId]);
  if (messages === null) return null;
  return <DiffDialog messages={messages} agentLabel={label} onDone={() => onDone()} />;
}
