// Where the demo keeps its local state (DESIGN 17; Phase 4a spec 4.12, 8.1), all under the repo
// root and all gitignored: demo-data/ (the embedded PostgreSQL and its generated passwords),
// sim-data/ (the simulator), trustees/ (trustee key shares) and keys/ (tier signing keys).
// Hosted mode (`npm run host`, hosting spec 2.3) keeps everything but keys/ in host-data/ instead:
// passkeys are bound to an RP ID, so dev data (localhost) and hosted data (the production site)
// can never be mixed. Injectable so tests use a temp root.
import { join } from 'node:path';

export interface DemoPaths {
  root: string;
  /** 'dev' (`npm run demo`) or 'hosted' (`npm run host`): selects the reset plan and messages. */
  mode: 'dev' | 'hosted';
  /** The command named in messages: 'npm run demo' or 'npm run host'. */
  command: string;
  /** The data folder's name in messages: 'demo-data' or 'host-data'. */
  dataName: string;
  demoData: string; // 0700
  pgDir: string; // the PostgreSQL data directory
  postmasterPid: string; // present while (or after an unclean stop of) the server
  secretsFile: string; // 0600: superuser and role passwords
  demoFile: string; // written once the bootstrap plan succeeded
  simData: string;
  trustees: string;
  keys: string;
  webDir: string;
  viteBin: string;
}

function common(root: string): Pick<DemoPaths, 'root' | 'keys' | 'webDir' | 'viteBin'> {
  return {
    root,
    keys: join(root, 'keys'),
    webDir: join(root, 'web'),
    viteBin: join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
  };
}

export function demoPaths(root: string): DemoPaths {
  const demoData = join(root, 'demo-data');
  const pgDir = join(demoData, 'pg');
  return {
    ...common(root),
    mode: 'dev',
    command: 'npm run demo',
    dataName: 'demo-data',
    demoData,
    pgDir,
    postmasterPid: join(pgDir, 'postmaster.pid'),
    secretsFile: join(demoData, 'secrets.json'),
    demoFile: join(demoData, 'demo.json'),
    simData: join(root, 'sim-data'),
    trustees: join(root, 'trustees'),
  };
}

/** Hosted mode (hosting spec 2.3): everything in <root>/host-data, keys/ shared with dev. */
export function hostedPaths(root: string): DemoPaths {
  const demoData = join(root, 'host-data');
  const pgDir = join(demoData, 'pg');
  return {
    ...common(root),
    mode: 'hosted',
    command: 'npm run host',
    dataName: 'host-data',
    demoData,
    pgDir,
    postmasterPid: join(pgDir, 'postmaster.pid'),
    secretsFile: join(demoData, 'secrets.json'),
    demoFile: join(demoData, 'demo.json'),
    simData: join(demoData, 'sim-data'),
    trustees: join(demoData, 'trustees'),
  };
}
