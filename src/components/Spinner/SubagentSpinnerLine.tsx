import * as React from 'react';
import { useElapsedTime } from '../../hooks/useElapsedTime.js';
import { useSettings } from '../../hooks/useSettings.js';
import { Box, Text, useAnimationFrame } from '../../ink.js';
import { formatNumber } from '../../utils/format.js';
import { SpinnerGlyph } from './SpinnerGlyph.js';
type Props = {
  /** What the agent is doing now, e.g. "Running sleep 45". */
  activity: string;
  /** When that step started, in ms. */
  since: number;
  /** Its tokens so far, when it reports them. */
  tokens?: number;
};

/**
 * The working line of a viewed subagent while it runs: a spinner, its current
 * step and how long that step has taken. Display only.
 */
export function SubagentSpinnerLine({
  activity,
  since,
  tokens
}: Props): React.ReactNode {
  const reducedMotion = useSettings().prefersReducedMotion ?? false;
  const [ref, time] = useAnimationFrame(reducedMotion ? null : 50, true);
  const elapsed = useElapsedTime(since, true, 1000);
  return <Box ref={ref} flexDirection="row" marginTop={1} width="100%">
      <SpinnerGlyph frame={reducedMotion ? 0 : Math.floor(time / 80)} messageColor="claude" reducedMotion={reducedMotion} time={time} />
      <Text color="claude">{activity}…</Text>
      <Text dimColor> ({elapsed}{tokens ? ` · ${formatNumber(tokens)} tokens` : ''})</Text>
    </Box>;
}
