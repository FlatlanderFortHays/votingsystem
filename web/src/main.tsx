import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { AppProvider, type AppServices } from './app-context.js';
import { apiMode, appConfig } from './config.js';
import { createApiClient } from './lib/api.js';
import { browserSessionStore } from './lib/storage.js';
import './styles.css';

const root = document.getElementById('root');
if (root === null) throw new Error('missing #root element');

const services: AppServices = {
  cfg: appConfig,
  mode: apiMode,
  api: createApiClient({ cfg: appConfig, mode: apiMode }),
  store: browserSessionStore(),
};

createRoot(root).render(
  <StrictMode>
    <AppProvider value={services}>
      <App />
    </AppProvider>
  </StrictMode>,
);
