// Entry point of `npm run trustee:decrypt` (Phase 5b; see decrypt.ts).
import { runDecrypt } from './decrypt.js';

process.exitCode = await runDecrypt(process.argv.slice(2), (line) => console.log(line));
