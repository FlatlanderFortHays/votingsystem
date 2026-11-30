// Deterministic labelled byte stream (SHA-256 in counter mode). Not a CSPRNG for secrets: it only
// makes the fake identities reproducible, so the state DMV seed and the browser sample helper agree.
import { concatBytes, lpUtf8, sha256, u32be } from '@vs/crypto/ledger';

export interface Rng {
  /** The next 4 stream bytes, big-endian. */
  nextU32(): number;
  /** nextU32() % n (n a positive integer; the tiny modulo bias is irrelevant for fake data). */
  int(n: number): number;
  /** list[int(list.length)]; the list must not be empty. */
  pick<T>(list: readonly T[]): T;
}

const SEED_TAG = 'vs/identities/v1';

/** seed = sha256(lpUtf8('vs/identities/v1') ‖ lpUtf8(label)); stream = sha256(seed ‖ u32be(0)) ‖ … */
export function createRng(label: string): Rng {
  const seed = sha256(concatBytes(lpUtf8(SEED_TAG), lpUtf8(label)));
  let counter = 0;
  let block: Uint8Array = new Uint8Array(0);
  let offset = 0;

  const nextU32 = (): number => {
    if (offset + 4 > block.length) {
      block = sha256(concatBytes(seed, u32be(counter)));
      counter += 1;
      offset = 0;
    }
    const value = new DataView(block.buffer, block.byteOffset, block.byteLength).getUint32(
      offset,
      false,
    );
    offset += 4;
    return value;
  };
  const int = (n: number): number => {
    if (!Number.isInteger(n) || n < 1 || n > 0xffff_ffff) {
      throw new RangeError(`int: ${n} is not an integer in 1..2^32-1`);
    }
    return nextU32() % n;
  };
  const pick = <T>(list: readonly T[]): T => {
    if (list.length === 0) throw new RangeError('pick: empty list');
    return list[int(list.length)] as T;
  };
  return { nextU32, int, pick };
}
