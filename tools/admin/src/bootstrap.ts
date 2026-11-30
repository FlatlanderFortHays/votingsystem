// Entry point of `npm run admin:bootstrap` (see cli.ts).
import { runBootstrap } from './cli.js';

process.exitCode = await runBootstrap(process.argv.slice(2), process.env, (line) =>
  console.log(line),
);
