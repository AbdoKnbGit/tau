import type { ThemeSetting } from './theme.js'

type Writer = (setting: ThemeSetting) => void
let mounted: Writer | undefined

/** The theme provider on screen: its writer redraws, then saves. */
export function mountThemeWriter(write: Writer): () => void {
  mounted = write
  return () => {
    if (mounted === write) mounted = undefined
  }
}

/** That writer, to set the theme from outside the components: none while
 * nothing is on screen. */
export const mountedThemeWriter = (): Writer | undefined => mounted
