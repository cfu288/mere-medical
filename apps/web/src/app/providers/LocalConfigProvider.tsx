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
  /**
   * Indicates whether the user had password protection on in the previous
   * release of Mere, which stored records with RxDB 13. After an update, Mere
   * uses it once to find the records of that release. Do not change it: if the
   * user goes back to that release, Mere needs this value to open the right
   * database. To learn whether password protection is on now, call
   * isEncrypted(db).
   */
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
 * Reads the saved local config outside React. Components use useLocalConfig.
 *
 * @returns the saved config merged over the defaults
 * @example const { registration_token } = getLocalConfig();
 */
export function getLocalConfig(): LocalConfig {
  // Let this throw if the browser blocks localStorage. With the default
  // settings instead, Mere could look for the records in the wrong database
  // after an update and show an empty app.
  const raw = localStorage.getItem('config');
  if (!raw) return defaultLocalConfig;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalConfig>;
    return { ...defaultLocalConfig, ...parsed };
  } catch {
    // If there's an error parsing, reset to defaults
    localStorage.removeItem('config');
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

  const updateLocalConfig = useCallback((config: Partial<LocalConfig>) => {
    const currentConfig = getLocalConfig();
    const newConfig = { ...currentConfig, ...config };
    // Let this throw if the browser cannot save, so that the app does not show
    // a change that will be gone after a reload.
    localStorage.setItem('config', JSON.stringify(newConfig));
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
