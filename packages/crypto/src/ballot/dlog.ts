// Small discrete logarithm by baby-step giant-step (DESIGN 8.6). Internal module: both
// tally.recoverCount and the elgamal.decryptWithSecret test helper use it, and keeping it here
// avoids an import cycle between tally.ts and elgamal.ts. Not re-exported from the barrel.
import { bytesToHex } from '../ledger/index.js';
import { TallyError } from './errors.js';
import {
  BASE_POINT,
  IDENTITY_POINT,
  mulPublic,
  pointToBytes,
  type RistrettoPoint,
} from './group.js';

const MAX_COUNT_LIMIT = 0xffff_ffff;

// One table per step size; a tally recovers many counts with the same bound.
const babyTables = new Map<number, Map<string, number>>();

function babyTable(m: number): Map<string, number> {
  const cached = babyTables.get(m);
  if (cached) return cached;
  const table = new Map<string, number>();
  let p = IDENTITY_POINT;
  for (let j = 0; j < m; j++) {
    table.set(bytesToHex(pointToBytes(p)), j);
    p = p.add(BASE_POINT);
  }
  if (babyTables.size >= 4) babyTables.clear();
  babyTables.set(m, table);
  return table;
}

// Smallest t in [0, maxCount] with t·G = M, or TallyError('count_not_found').
export function smallDiscreteLog(M: RistrettoPoint, maxCount: number): number {
  if (!Number.isSafeInteger(maxCount) || maxCount < 0 || maxCount > MAX_COUNT_LIMIT) {
    throw new TallyError('bad_max_count', `maxCount must be an integer in 0..2^32-1`);
  }
  const m = Math.ceil(Math.sqrt(maxCount + 1));
  const table = babyTable(m);
  const giant = mulPublic(BASE_POINT, BigInt(m)).negate();
  let gamma = M;
  for (let i = 0; i <= m; i++) {
    const j = table.get(bytesToHex(pointToBytes(gamma)));
    if (j !== undefined) {
      const t = i * m + j;
      if (t <= maxCount) return t;
      break;
    }
    gamma = gamma.add(giant);
  }
  throw new TallyError('count_not_found', `no count in [0, ${maxCount}] matches`);
}
