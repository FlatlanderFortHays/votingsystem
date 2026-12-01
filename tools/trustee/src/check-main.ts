// Entry point of `npm run trustee:check` (check-manifest; see cli.ts).
import { runCheckManifest } from './cli.js';

process.exitCode = await runCheckManifest(process.argv.slice(2), (line) => console.log(line));
