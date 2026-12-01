import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type ProxyOptions } from 'vite';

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

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy },
});
