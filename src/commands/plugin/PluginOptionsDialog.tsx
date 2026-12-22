import figures from 'figures';
import React, { useEffect, useState } from 'react';
import { Dialog } from '../../components/design-system/Dialog.js';
import { useTabHeaderFocus } from '../../components/design-system/Tabs.js';
import { stringWidth } from '../../ink/stringWidth.js';
// eslint-disable-next-line custom-rules/prefer-use-keybindings -- raw text input for config dialog
import { Box, Text, useInput } from '../../ink.js';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { isEnvTruthy } from '../../utils/envUtils.js';
import type { PluginOptionSchema, PluginOptionValues } from '../../utils/plugins/pluginOptionsStorage.js';

/**
 * Build the onSave payload from collected string inputs.
 *
 * Sensitive fields are never prepopulated in the text buffer (security), so
 * by the time the user reaches the last field every sensitive field they
 * stepped through contains '' in collected. To avoid silently wiping saved
 * secrets on reconfigure: if a sensitive field is '' AND initialValues has
 * a value for it, OMIT the key entirely. savePluginOptions only writes keys
 * it receives, so omitting = keep existing.
 *
 * Exported for unit testing.
 */
export function buildFinalValues(fields: string[], collected: Record<string, string>, configSchema: PluginOptionSchema, initialValues: PluginOptionValues | undefined): PluginOptionValues {
  const finalValues: PluginOptionValues = {};
  for (const fieldKey of fields) {
    const schema = configSchema[fieldKey];
    const value = collected[fieldKey] ?? '';
    if (schema?.sensitive === true && value === '' && initialValues?.[fieldKey] !== undefined) {
      continue;
    }
    if (schema?.type === 'number') {
      // Number('') returns 0, not NaN — omit blank number inputs so
      // validateUserConfig's required check actually catches them.
      if (value.trim() === '') continue;
      const num = Number(value);
      finalValues[fieldKey] = Number.isNaN(num) ? value : num;
    } else if (schema?.type === 'boolean') {
      finalValues[fieldKey] = isEnvTruthy(value);
    } else {
      finalValues[fieldKey] = value;
    }
  }
  return finalValues;
}
type Props = {
  title: string;
  subtitle: string;
  configSchema: PluginOptionSchema;
  /** Pre-fill fields when reconfiguring. Sensitive fields are not prepopulated. */
  initialValues?: PluginOptionValues;
  onSave: (config: PluginOptionValues) => void;
  onCancel: () => void;
};
/** What a field is picked from, or undefined for one that is typed. */
function choicesOf(field: PluginOptionSchema[string]): readonly string[] | undefined {
  return field.type === 'boolean' ? YES_NO : field.options;
}
const YES_NO = ['true', 'false'];
export function PluginOptionsDialog({
  title,
  subtitle,
  configSchema,
  initialValues,
  onSave,
  onCancel
}: Props): React.ReactNode {
  const fields = Object.keys(configSchema);
  const initialFor = (key: string): string => {
    const field = configSchema[key]!;
    if (field.sensitive === true) return '';
    const value = String(initialValues?.[key] ?? '');
    const choices = choicesOf(field);
    return !choices || choices.includes(value) ? value : field.type === 'boolean' ? 'false' : choices[0]!;
  };
  const [index, setIndex] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [input, setInput] = useState(() => fields[0] ? initialFor(fields[0]) : '');
  const current = fields[index];
  const field = current === undefined ? undefined : configSchema[current];
  const choices = field && choicesOf(field);
  const isLast = index === fields.length - 1;

  // The tab row above takes Tab and the arrows as long as it has the focus,
  // and what was filled in would be gone with this tab.
  const { blurHeader, focusHeader } = useTabHeaderFocus();
  useEffect(() => {
    blurHeader();
    return focusHeader;
  }, [blurHeader, focusHeader]);

  // The Settings context: typing 'n' must not cancel.
  useKeybinding('confirm:no', onCancel, {
    context: 'Settings'
  });
  // Every other key is read here, not as a binding of a confirmation: 'y'
  // is Enter there, and part of a value here.
  useInput((char, key, event) => {
    if (current === undefined) return;
    if (key.return || key.tab) {
      event.stopImmediatePropagation();
      if (key.tab && (key.shift || isLast)) return;
      const next = {
        ...values,
        [current]: input
      };
      if (isLast) return onSave(buildFinalValues(fields, next, configSchema, initialValues));
      setValues(next);
      setIndex(index + 1);
      setInput(initialFor(fields[index + 1]!));
    } else if (choices) {
      const step = key.downArrow || key.rightArrow || char === ' ' ? 1 : key.upArrow || key.leftArrow ? -1 : 0;
      if (step) setInput(shown => choices[(choices.indexOf(shown) + step + choices.length) % choices.length]!);
    } else if (key.backspace || key.delete) {
      setInput(shown => shown.slice(0, -1));
    } else if (char && !key.ctrl && !key.meta) {
      setInput(shown => shown + char);
    }
  });
  if (!field || current === undefined) return null;
  return <Dialog title={title} subtitle={subtitle} onCancel={onCancel} isCancelActive={false}>
      <Box flexDirection="column">
        <Text bold>{field.title || current}{field.required === true && <Text color="error"> *</Text>}</Text>
        {field.description && <Text dimColor>{field.description}</Text>}
        {choices ? <Box marginTop={1} flexDirection="column">
            {choices.map(choice => <Text key={choice} color={choice === input ? 'suggestion' : undefined}>
                {choice === input ? figures.pointer : ' '} {choice}
              </Text>)}
          </Box> : <Box marginTop={1}>
            <Text>{figures.pointerSmall} </Text>
            <Text>{field.sensitive === true ? '*'.repeat(stringWidth(input)) : input}</Text>
            <Text>█</Text>
          </Box>}
      </Box>
      <Box flexDirection="column">
        <Text dimColor>Field {index + 1} of {fields.length}</Text>
        <Text dimColor>{choices ? '↑/↓: Choose · ' : ''}{isLast ? 'Enter: Save configuration' : 'Tab: Next field · Enter: Save and continue'}</Text>
      </Box>
    </Dialog>;
}
