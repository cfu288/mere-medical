import React, {
  useRef,
  useContext,
  useCallback,
  PropsWithChildren,
  useEffect,
  useState,
} from 'react';
import {
  AI_DEFAULTS,
  DEFAULT_AI_PROVIDER,
} from '../../features/ai-chat/constants/defaults';
import {
  DEFAULT_THEME_PREFERENCE,
  ThemePreference,
} from '../../shared/utils/theme';

interface LocalConfig {
  use_encrypted_database: boolean;
  developer_mode_enabled?: boolean;
  theme?: ThemePreference;
  experimental_features_enabled?: boolean;
  experimental__use_openai_rag?: boolean;
  experimental__openai_api_key?: string;
  experimental__ai_provider?: 'openai' | 'ollama';
  experimental__ollama_endpoint?: string;
  experimental__ollama_model?: string;
  registration_token?: string;
}

const defaultLocalConfig: LocalConfig = {
  use_encrypted_database: false,
  developer_mode_enabled: false,
  theme: DEFAULT_THEME_PREFERENCE,
  experimental_features_enabled: false,
  experimental__use_openai_rag: false,
  experimental__openai_api_key: '',
  experimental__ai_provider: DEFAULT_AI_PROVIDER,
  experimental__ollama_endpoint: AI_DEFAULTS.OLLAMA.ENDPOINT,
  experimental__ollama_model: AI_DEFAULTS.OLLAMA.MODEL,
};

/**
 * Names the localStorage key for settings. Mere no longer writes the old
 * `config` key, so that an older version still finds its own settings there
 * after a rollback.
 */
const CONFIG_KEY = 'config_v2';
const LEGACY_CONFIG_KEY = 'config';

/**
 * Reads the saved local config outside React. Components use useLocalConfig.
 *
 * @returns the saved config merged over the defaults
 * @example const { registration_token } = getLocalConfig();
 */
export function getLocalConfig(): LocalConfig {
  // Outside the try: a storage error is not a bad config, see LocalConfigProvider.
  const raw =
    localStorage.getItem(CONFIG_KEY) ?? localStorage.getItem(LEGACY_CONFIG_KEY);
  if (!raw) return defaultLocalConfig;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalConfig>;
    return { ...defaultLocalConfig, ...parsed };
  } catch {
    // If there's an error parsing, reset to defaults
    localStorage.removeItem(CONFIG_KEY);
    return defaultLocalConfig;
  }
}

type LocalConfigProviderProps = PropsWithChildren<unknown>;

const LocalConfigContext = React.createContext<LocalConfig>(defaultLocalConfig);
const UpdateLocalConfigContext = React.createContext<
  (config: Partial<LocalConfig>) => void
>(() => undefined);

export function LocalConfigProvider(props: LocalConfigProviderProps) {
  const [config, setConfig] = useState<LocalConfig | undefined>(undefined),
    hasRun = useRef(false);

  // DO NOT catch storage errors here or in getLocalConfig and fall back to the
  // defaults. use_encrypted_database picks which database opens, and callers
  // such as the encryption toggle reload the page right after saving it: a
  // read that silently returns the defaults opens the unencrypted database, and
  // a save that silently fails reloads into the old mode. Mere keeps records in
  // IndexedDB, so it cannot run without site storage anyway.
  const updateLocalConfig = useCallback((config: Partial<LocalConfig>) => {
    const currentConfig = getLocalConfig();
    const newConfig = { ...currentConfig, ...config };
    localStorage.setItem(CONFIG_KEY, JSON.stringify(newConfig));
    setConfig(newConfig);
  }, []);

  useEffect(() => {
    if (!hasRun.current) {
      hasRun.current = true;
      const config = getLocalConfig();
      setConfig(config);
    }
  }, []);

  if (config) {
    return (
      <LocalConfigContext.Provider value={config}>
        <UpdateLocalConfigContext.Provider value={updateLocalConfig}>
          {props.children}
        </UpdateLocalConfigContext.Provider>
      </LocalConfigContext.Provider>
    );
  }

  return null;
}

export function useLocalConfig() {
  const context = useContext(LocalConfigContext);
  return context;
}

export function useUpdateLocalConfig() {
  const context = useContext(UpdateLocalConfigContext);
  return context;
}
