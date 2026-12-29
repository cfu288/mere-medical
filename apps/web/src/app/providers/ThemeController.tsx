import { useEffect } from 'react';
import { useLocalConfig } from './LocalConfigProvider';
import {
  applyTheme,
  DARK_COLOR_SCHEME_QUERY,
  resolveTheme,
} from '../../shared/utils/theme';

/** Applies the chosen theme; `index.html` sets the initial theme before mount. */
export function ThemeController() {
  const { theme } = useLocalConfig();

  useEffect(() => {
    const media = window.matchMedia
      ? window.matchMedia(DARK_COLOR_SCHEME_QUERY)
      : undefined;
    const apply = () => applyTheme(resolveTheme(theme, !!media?.matches));
    apply();
    if (!media) {
      return undefined;
    }
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  return null;
}
