// The only module that imports the config JSON or reads import.meta.env. Everything else takes the
// config and mode as arguments, so web/test runs under plain Node.
import rawConfig from '../../config/jurisdictions.json';
import { parseJurisdictionsConfig, type JurisdictionsConfig } from '@vs/shared';
import type { ApiMode } from './lib/tiers.js';

export const appConfig: JurisdictionsConfig = parseJurisdictionsConfig(rawConfig);

/** Dev server: Vite proxy paths. Built site: each tier's publicUrl. */
export const apiMode: ApiMode = import.meta.env.DEV ? 'dev' : 'production';
