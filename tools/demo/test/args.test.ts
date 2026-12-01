// `npm run demo` flags (Phase 4a spec 4.13): parsing only, nothing on disk.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { SIM_DEFAULT_PORT } from '@vs/shared';
import { DEFAULT_PG_PORT, DemoUsageError, parseDemoArgs } from '../src/args.js';

const defaults = { configPath: '/repo/config/jurisdictions.json' };
const parse = (argv: string[], env: Record<string, string> = {}) =>
  parseDemoArgs(argv, env, defaults);

describe('parseDemoArgs', () => {
  it('no flags: start everything on the default ports and config', () => {
    assert.deepEqual(parse([]), {
      mode: 'run',
      web: true,
      sim: true,
      pgPort: DEFAULT_PG_PORT,
      simPort: SIM_DEFAULT_PORT,
      configPath: resolve(defaults.configPath),
      stopOnStdinEnd: false,
    });
    assert.equal(DEFAULT_PG_PORT, 8690);
    assert.equal(SIM_DEFAULT_PORT, 8700);
  });

  it('--no-web, --no-sim, --config and --stop-on-stdin-end', () => {
    const a = parse(['--no-web', '--no-sim', '--config', 'x/cfg.json', '--stop-on-stdin-end']);
    assert.equal(a.mode, 'run');
    if (a.mode !== 'run') return;
    assert.equal(a.web, false);
    assert.equal(a.sim, false);
    assert.equal(a.configPath, resolve('x/cfg.json'));
    assert.equal(a.stopOnStdinEnd, true);
  });

  it('ports: --pg-port wins over DEMO_PG_PORT; SIM_PORT from the environment', () => {
    const fromEnv = parse([], { DEMO_PG_PORT: '9100', SIM_PORT: '9200' });
    assert.ok(fromEnv.mode === 'run' && fromEnv.pgPort === 9100 && fromEnv.simPort === 9200);
    const flag = parse(['--pg-port', '9101'], { DEMO_PG_PORT: '9100' });
    assert.ok(flag.mode === 'run' && flag.pgPort === 9101);
    const empty = parse([], { DEMO_PG_PORT: '', SIM_PORT: '' });
    assert.ok(empty.mode === 'run' && empty.pgPort === 8690 && empty.simPort === 8700);
    for (const bad of ['0', '65536', 'abc', '-1', '80.5', '']) {
      assert.throws(() => parse(['--pg-port', bad]), DemoUsageError, bad);
    }
    assert.throws(() => parse([], { DEMO_PG_PORT: 'x' }), /DEMO_PG_PORT/);
    assert.throws(() => parse([], { SIM_PORT: '99999' }), /SIM_PORT/);
  });

  it('--reset alone only lists; --reset --yes deletes; nothing else combines with them', () => {
    assert.deepEqual(parse(['--reset']), { mode: 'reset', confirmed: false });
    assert.deepEqual(parse(['--reset', '--yes']), { mode: 'reset', confirmed: true });
    assert.deepEqual(parse(['--yes', '--reset']), { mode: 'reset', confirmed: true });
    assert.throws(() => parse(['--yes']), /--yes only confirms --reset/);
    assert.throws(() => parse(['--reset', '--no-web']), /--reset takes only --yes/);
    assert.throws(
      () => parse(['--reset', '--yes', '--pg-port', '9000']),
      /--reset takes only --yes/,
    );
  });

  it('refuses unknown flags and positionals', () => {
    assert.throws(() => parse(['--force']), DemoUsageError);
    assert.throws(() => parse(['start']), DemoUsageError);
    assert.throws(() => parse(['--pg-port']), DemoUsageError);
  });
});
