// `npm run demo` flags (Phase 4a spec 4.13) and `npm run host` (--hosted, hosting spec 2.1):
// parsing only, nothing on disk.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { HOST_PROXY_DEFAULT_PORT, SIM_DEFAULT_PORT } from '@vs/shared';
import { DEFAULT_PG_PORT, DEMO_USAGE, DemoUsageError, parseDemoArgs } from '../src/args.js';

const defaults = { configPath: '/repo/config/jurisdictions.json' };
const parse = (argv: string[], env: Record<string, string> = {}) =>
  parseDemoArgs(argv, env, defaults);

describe('parseDemoArgs', () => {
  it('no flags: start everything on the default ports and config', () => {
    assert.deepEqual(parse([]), {
      mode: 'run',
      hosted: false,
      web: true,
      sim: true,
      pgPort: DEFAULT_PG_PORT,
      simPort: SIM_DEFAULT_PORT,
      proxyPort: HOST_PROXY_DEFAULT_PORT,
      visitorRateMultiplier: 1,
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
    assert.deepEqual(parse(['--reset']), { mode: 'reset', confirmed: false, hosted: false });
    assert.deepEqual(parse(['--reset', '--yes']), {
      mode: 'reset',
      confirmed: true,
      hosted: false,
    });
    assert.deepEqual(parse(['--yes', '--reset']), {
      mode: 'reset',
      confirmed: true,
      hosted: false,
    });
    assert.throws(() => parse(['--yes']), /--yes only confirms --reset/);
    assert.throws(() => parse(['--reset', '--no-web']), /--reset takes only --yes/);
    assert.throws(
      () => parse(['--reset', '--yes', '--pg-port', '9000']),
      /--reset takes only --yes/,
    );
  });

  it('--hosted: no web, always the simulator, the proxy port and the visitor multiplier', () => {
    assert.deepEqual(parse(['--hosted']), {
      mode: 'run',
      hosted: true,
      web: false,
      sim: true,
      pgPort: DEFAULT_PG_PORT,
      simPort: SIM_DEFAULT_PORT,
      proxyPort: HOST_PROXY_DEFAULT_PORT,
      visitorRateMultiplier: 1,
      configPath: resolve(defaults.configPath),
      stopOnStdinEnd: false,
    });
    assert.equal(HOST_PROXY_DEFAULT_PORT, 8790);
    const a = parse(['--hosted', '--proxy-port', '9300', '--visitor-rate-multiplier', '3'], {
      HOST_PROXY_PORT: '9301',
      DEMO_PG_PORT: '9100',
      SIM_PORT: '9200',
    });
    assert.ok(a.mode === 'run');
    assert.equal(a.proxyPort, 9300, 'the flag wins over HOST_PROXY_PORT');
    assert.equal(a.visitorRateMultiplier, 3);
    assert.equal(a.pgPort, 9100);
    assert.equal(a.simPort, 9200);
    const fromEnv = parse(['--hosted'], { HOST_PROXY_PORT: '9301' });
    assert.ok(fromEnv.mode === 'run' && fromEnv.proxyPort === 9301);
    const empty = parse(['--hosted'], { HOST_PROXY_PORT: '' });
    assert.ok(empty.mode === 'run' && empty.proxyPort === 8790);
    // Without --hosted, HOST_PROXY_PORT is not even read.
    const dev = parse([], { HOST_PROXY_PORT: 'junk' });
    assert.ok(dev.mode === 'run' && dev.proxyPort === 8790 && !dev.hosted);
    const stdin = parse(['--hosted', '--stop-on-stdin-end', '--config', 'c.json']);
    assert.ok(
      stdin.mode === 'run' && stdin.stopOnStdinEnd && stdin.configPath === resolve('c.json'),
    );
  });

  it('--hosted refusals: dev-only flags, hosted-only flags without it, bad values', () => {
    assert.throws(() => parse(['--hosted', '--no-web']), DemoUsageError);
    assert.throws(() => parse(['--hosted', '--no-sim']), /--hosted always runs the simulator/);
    assert.throws(() => parse(['--proxy-port', '9300']), /only work with --hosted/);
    assert.throws(() => parse(['--visitor-rate-multiplier', '2']), /only work with --hosted/);
    for (const bad of ['0', '65536', 'x', '']) {
      assert.throws(() => parse(['--hosted', '--proxy-port', bad]), DemoUsageError, bad);
    }
    assert.throws(() => parse(['--hosted'], { HOST_PROXY_PORT: 'x' }), /HOST_PROXY_PORT/);
    for (const bad of ['0', '101', '1.5', '-1', 'two', '', '1000']) {
      assert.throws(
        () => parse(['--hosted', '--visitor-rate-multiplier', bad]),
        /--visitor-rate-multiplier/,
        bad,
      );
    }
    assert.ok(parse(['--hosted', '--visitor-rate-multiplier', '100']).mode === 'run');
  });

  it('--hosted --reset [--yes]: only --yes and --hosted combine with --reset', () => {
    assert.deepEqual(parse(['--hosted', '--reset']), {
      mode: 'reset',
      confirmed: false,
      hosted: true,
    });
    assert.deepEqual(parse(['--reset', '--yes', '--hosted']), {
      mode: 'reset',
      confirmed: true,
      hosted: true,
    });
    assert.throws(
      () => parse(['--hosted', '--reset', '--proxy-port', '9300']),
      /--reset takes only --yes and --hosted/,
    );
    assert.throws(
      () => parse(['--hosted', '--reset', '--visitor-rate-multiplier', '2']),
      /--reset takes only/,
    );
    assert.throws(() => parse(['--hosted', '--yes']), /--yes only confirms --reset/);
  });

  it('the usage text names npm run host and the hosted flags', () => {
    for (const s of ['npm run host', '--hosted', '--proxy-port', '--visitor-rate-multiplier']) {
      assert.ok(DEMO_USAGE.includes(s), s);
    }
  });

  it('refuses unknown flags and positionals', () => {
    assert.throws(() => parse(['--force']), DemoUsageError);
    assert.throws(() => parse(['start']), DemoUsageError);
    assert.throws(() => parse(['--pg-port']), DemoUsageError);
  });
});
