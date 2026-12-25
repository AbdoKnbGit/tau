import { feature } from 'bun:bundle';
import * as React from 'react';
import type { LocalJSXCommandContext } from '../../commands.js';
import { ContextVisualization } from '../../components/ContextVisualization.js';
import { RefreshableDialog } from '../../components/RefreshableDialog.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { microcompactMessages } from '../../services/compact/microCompact.js';
import type { LocalJSXCommandOnDone } from '../../types/command.js';
import type { Message } from '../../types/message.js';
import { analyzeContextUsage, buildContextGrid, type ContextData } from '../../utils/analyzeContext.js';
import { getMessagesAfterCompactBoundary } from '../../utils/messages.js';
import { renderToAnsiString } from '../../utils/staticRender.js';

/**
 * Apply the same context transforms query.ts does before the API call, so
 * /context shows what the model actually sees rather than the REPL's raw
 * history. Without projectView the token count overcounts by however much
 * was collapsed — user sees "180k, 3 spans collapsed" when the API sees 120k.
 */
function toApiView(messages: Message[]): Message[] {
  let view = getMessagesAfterCompactBoundary(messages);
  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const {
      projectView
    } = require('../../services/contextCollapse/operations.js') as typeof import('../../services/contextCollapse/operations.js');
    /* eslint-enable @typescript-eslint/no-require-imports */
    view = projectView(view);
  }
  return view;
}

async function getContextData(
  context: LocalJSXCommandContext,
  messages: Message[],
): Promise<ContextData> {
  const apiView = toApiView(messages);

  // Microcompact the API view to match the messages sent to the model.
  const { messages: compactedMessages } = await microcompactMessages(apiView);

  // Use terminal width to size the context visualization.
  const terminalWidth = process.stdout.columns || 80;
  const appState = context.getAppState();

  // Analyze compacted messages while retaining the API view for usage extraction.
  return analyzeContextUsage(
    compactedMessages,
    context.options.mainLoopModel,
    async () => appState.toolPermissionContext,
    context.options.tools,
    appState.agentDefinitions,
    terminalWidth,
    context, // Include full context for system prompt calculation.
    undefined, // No main-thread agent definition is supplied.
    apiView, // Preserve API-view messages for usage extraction.
  );
}

/** A resize redraws the grid from the same counts. */
function ContextReport({ data }: { data: ContextData }): React.ReactNode {
  const { columns } = useTerminalSize();
  const sized = React.useMemo(
    () => ({
      ...data,
      gridRows: buildContextGrid(data.categories, data.rawMaxTokens, columns),
    }),
    [data, columns],
  );
  return <ContextVisualization data={sized} hideTitle />;
}

type ContextDialogProps = {
  context: LocalJSXCommandContext;
  onDone: LocalJSXCommandOnDone;
};

function ContextDialog({ context, onDone }: ContextDialogProps): React.ReactNode {
  const load = React.useCallback(
    () => getContextData(context, context.getLatestMessages()),
    [context],
  );
  return (
    <RefreshableDialog
      title="Context Usage"
      load={load}
      onClose={() => onDone('Context dialog dismissed', { display: 'system' })}
    >
      {data => <ContextReport data={data} />}
    </RefreshableDialog>
  );
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): Promise<React.ReactNode> {
  if (context.unattended) {
    const data = await getContextData(context, context.messages);
    // Rendered to a string to keep the colors in the conversation.
    onDone(await renderToAnsiString(<ContextVisualization data={data} />));
    return null;
  }
  return <ContextDialog context={context} onDone={onDone} />;
}
