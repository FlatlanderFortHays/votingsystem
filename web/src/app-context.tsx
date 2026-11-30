import { createContext, useContext, type ReactNode } from 'react';
import type { JurisdictionsConfig } from '@vs/shared';
import type { ApiClient } from './lib/api.js';
import type { KeyValueStore } from './lib/storage.js';
import type { ApiMode } from './lib/tiers.js';

export interface AppServices {
  cfg: JurisdictionsConfig;
  mode: ApiMode;
  api: ApiClient;
  store: KeyValueStore;
}

const AppContext = createContext<AppServices | null>(null);

export function AppProvider({ value, children }: { value: AppServices; children: ReactNode }) {
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppServices {
  const value = useContext(AppContext);
  if (value === null) throw new Error('useApp must be used inside <AppProvider>');
  return value;
}
