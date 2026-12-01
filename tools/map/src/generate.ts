// `npm run map:generate -- [--config <path>] [--out <path>]`
// Writes web/src/map/counties.generated.ts (DESIGN 15) from us-atlas's counties-10m.json. Exits 1
// with a clear message when a configured county's FIPS code does not match its name or state.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Topology } from 'topojson-specification';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig, REPO_ROOT } from '@vs/shared/node';
import { buildMapData, MAX_MAP_MODULE_BYTES, renderModule } from './build.js';

const DEFAULT_MAP_OUT = join(REPO_ROOT, 'web', 'src', 'map', 'counties.generated.ts');

try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: DEFAULT_CONFIG_PATH },
      out: { type: 'string', default: DEFAULT_MAP_OUT },
    },
    strict: true,
    allowPositionals: false,
  });
  const cfg = loadJurisdictionsConfig(resolve(values.config));
  const atlasPath = createRequire(import.meta.url).resolve('us-atlas/counties-10m.json');
  const topology = JSON.parse(readFileSync(atlasPath, 'utf8')) as Topology;
  const data = buildMapData(cfg, topology);
  const text = renderModule(data);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_MAP_MODULE_BYTES) {
    throw new Error(`the map module would be ${bytes} bytes (limit ${MAX_MAP_MODULE_BYTES})`);
  }
  const out = resolve(values.out);
  writeFileSync(out, text, 'utf8');
  console.log(
    `map: ${data.counties.length} counties, ${data.context.length} context counties, ` +
      `${data.states.length} states, ${bytes} bytes -> ${out}`,
  );
} catch (error) {
  console.error(`map:generate: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
