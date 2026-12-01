// Where the demo keeps its local state (DESIGN 17; Phase 4a spec 4.12, 8.1), all under the repo
// root and all gitignored: demo-data/ (the embedded PostgreSQL and its generated passwords),
// sim-data/ (the simulator), trustees/ (trustee key shares) and keys/ (tier signing keys).
// Injectable so tests use a temp root.
import { join } from 'node:path';

export interface DemoPaths {
  root: string;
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

export function demoPaths(root: string): DemoPaths {
  const demoData = join(root, 'demo-data');
  const pgDir = join(demoData, 'pg');
  return {
    root,
    demoData,
    pgDir,
    postmasterPid: join(pgDir, 'postmaster.pid'),
    secretsFile: join(demoData, 'secrets.json'),
    demoFile: join(demoData, 'demo.json'),
    simData: join(root, 'sim-data'),
    trustees: join(root, 'trustees'),
    keys: join(root, 'keys'),
    webDir: join(root, 'web'),
    viteBin: join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
  };
}
