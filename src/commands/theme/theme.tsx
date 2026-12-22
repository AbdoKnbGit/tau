import * as React from 'react';
import type { CommandResultDisplay } from '../../commands.js';
import { Pane } from '../../components/design-system/Pane.js';
import { ThemePicker } from '../../components/ThemePicker.js';
import { usePreviewTheme, useTheme, useThemeSetting } from '../../ink.js';
import type { LocalJSXCommandCall } from '../../types/command.js';
import { writeConfigRow } from '../../utils/plugins/mods/configChange.js';
import { THEME_SETTINGS, type ThemeSetting } from '../../utils/theme.js';
type Props = {
  onDone: (result?: string, options?: {
    display?: CommandResultDisplay;
  }) => void;
};
function ThemePickerCommand({ onDone }: Props): React.ReactNode {
  const [, setTheme] = useTheme();
  const { cancelPreview } = usePreviewTheme();
  const current = useThemeSetting();
  const pick = async (setting: ThemeSetting): Promise<void> => {
    let picked = setting;
    const refusal = await writeConfigRow('theme', setting, current, theme => {
      picked = theme;
      setTheme(theme);
    }, THEME_SETTINGS);
    if (refusal !== undefined) cancelPreview();
    onDone(refusal === undefined ? `Theme set to ${picked}` : `Theme not changed: ${refusal}`);
  };
  return <Pane color="permission">
      <ThemePicker onThemeSelect={setting => void pick(setting)} onCancel={() => onDone('Theme picker dismissed', {
      display: 'system'
    })} skipExitHandling={true} />
    </Pane>;
}
export const call: LocalJSXCommandCall = async (onDone, _context) => {
  return <ThemePickerCommand onDone={onDone} />;
};
