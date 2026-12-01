// Entry point of `npm run trustee:keygen` (see cli.ts).
import { runKeygen } from './cli.js';

process.exitCode = await runKeygen(process.argv.slice(2), (line) => console.log(line));
