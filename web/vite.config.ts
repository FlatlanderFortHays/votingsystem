import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from 'vite';
// Imported by relative path (no workspace packages in the Vite config); the file has no imports.
import { API_ORIGIN_ENV, parseApiOrigin, rewriteConnectSrc } from './src/lib/api-origin.js';

// Dev-only proxy mapping DESIGN 3's routes to the local tier instances, and /sim to the local
// simulator that `npm run demo` starts (DESIGN 20; SIM_PORT, default 8700, path kept as is). Reads
// the config directly: the Vite config must not import workspace TypeScript packages.
interface Endpoint {
  id: string;
  devPort: number;
}
interface ProxyConfig {
  federal: Endpoint;
  states: (Endpoint & { counties: Endpoint[] })[];
}

const configPath = fileURLToPath(new URL('../config/jurisdictions.json', import.meta.url));
/** web/: the env folder (.env, .env.local, .env.<mode>, .env.<mode>.local) for every command. */
const webDir = fileURLToPath(new URL('.', import.meta.url));

/**
 * The build's API origin from exactly what Vite puts in import.meta.env (review F9): a
 * VITE_VS_API_ORIGIN in the shell (Cloudflare Pages) wins over the same variable in web/.env*
 * files, which are read too. Throws ApiOriginError for anything but an exact https origin.
 */
export function buildApiOrigin(mode: string, envDir: string = webDir): string | null {
  return parseApiOrigin(loadEnv(mode, envDir, 'VITE_')[API_ORIGIN_ENV]);
}
const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as ProxyConfig;

function route(prefix: string, port: number): [string, ProxyOptions] {
  return [
    prefix,
    {
      target: `http://127.0.0.1:${port}`,
      changeOrigin: true,
      rewrite: (p: string) => p.slice(prefix.length) || '/',
    },
  ];
}

const simPort = Number(process.env.SIM_PORT ?? 8700);

const proxy: Record<string, ProxyOptions> = Object.fromEntries([
  route('/api/federal', cfg.federal.devPort),
  ...cfg.states.flatMap((s) => [
    route(`/api/state/${s.id}`, s.devPort),
    ...s.counties.map((c) => route(`/api/county/${c.id}`, c.devPort)),
  ]),
  // changeOrigin sets Host to 127.0.0.1:<port>, which the simulator's Host check expects.
  ['/sim', { target: `http://127.0.0.1:${simPort}`, changeOrigin: true }],
]);

/**
 * Hosting spec 5.1: after the build, tighten the CSP's connect-src in <outDir>/_headers from the
 * placeholder "'self' https:" to "'self' <API origin>" (or "'self'" alone without one). A missing
 * file or a failed rewrite fails the build.
 */
function cspConnectSrc(apiOrigin: string | null): Plugin {
  let headersPath = '';
  return {
    name: 'vs-csp-connect-src',
    apply: 'build',
    configResolved(config) {
      headersPath = resolve(config.root, config.build.outDir, '_headers');
    },
    closeBundle(error) {
      if (error !== undefined) return;
      const text = readFileSync(headersPath, 'utf8');
      writeFileSync(headersPath, rewriteConnectSrc(text, apiOrigin));
    },
  };
}

export default defineConfig(({ command, mode }) => {
  if (command !== 'build') {
    // Dev server: VITE_VS_API_ORIGIN is ignored (the site uses the proxy table above).
    return {
      envDir: webDir,
      plugins: [react()],
      // The passphrase worker (lib/passphrase.worker.ts) as an ES module, like the build.
      worker: { format: 'es' },
      server: { port: 5173, strictPort: true, proxy },
    };
  }
  // The same value the bundle gets, validated (a throw fails the build), and the same value the
  // CSP's connect-src allows: the two can never disagree.
  const apiOrigin = buildApiOrigin(mode);
  return {
    envDir: webDir,
    plugins: [react(), cspConnectSrc(apiOrigin)],
    // The passphrase worker is emitted as its own same-origin /assets/*.js ES module, which
    // script-src 'self' already allows (never an inline or blob worker: default-src 'self').
    worker: { format: 'es' },
    server: { port: 5173, strictPort: true, proxy },
  };
});
