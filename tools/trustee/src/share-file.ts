// Trustee key files (Phase 3 spec 4.4, 13; DESIGN 8.2, 9). `<trusteeId>.share.json` holds one
// trustee's secret key share s_i for one election: written once (flag wx, mode 0600, in a 0700
// directory), never uploaded, never printed. `<trusteeId>.pub.json` is the public TrusteePublicKey
// ({ trusteeId, publicKey, pok }) the trustee hands to the federal admin.
//
// Every error here names the path and, for an invalid file, the invalid field names only: never
// the file's contents (not even through a JSON parser message, which quotes the input).
// Phase 5b: `<trusteeId>.shares.json` (decrypt.ts) is the trustee's public decryption shares for the
// count, which the election admin uploads; it is written with the public file mode.
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  TRUSTEE_ID_RE,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type TrusteePublicKeyWire,
  type TrusteeShareFile,
} from '@vs/shared';

export const SHARE_FILE_SUFFIX = '.share.json';
export const PUBLIC_FILE_SUFFIX = '.pub.json';
export const SHARE_FILE_MODE = 0o600;
export const PUBLIC_FILE_MODE = 0o644;
export const TRUSTEE_DIR_MODE = 0o700;

/** A trustee file problem; the message never contains file contents. */
export class TrusteeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrusteeFileError';
  }
}

export interface TrusteeFilePaths {
  share: string;
  pub: string;
}

export function trusteeFilePaths(dir: string, trusteeId: string): TrusteeFilePaths {
  // The id becomes a file name, so it must never contain path separators or dots.
  if (!TRUSTEE_ID_RE.test(trusteeId))
    throw new TrusteeFileError(`invalid trustee id "${trusteeId}"`);
  return {
    share: join(dir, `${trusteeId}${SHARE_FILE_SUFFIX}`),
    pub: join(dir, `${trusteeId}${PUBLIC_FILE_SUFFIX}`),
  };
}

/** Whether anything (a file, a directory, a dangling symlink) exists at `path`. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function errnoText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : 'read failed';
}

/** The invalid field names of a failed parse (never the values). */
export function invalidFields(issues: readonly { path: readonly PropertyKey[] }[]): string {
  const fields = [
    ...new Set(issues.map((i) => (i.path.length > 0 ? i.path.map(String).join('.') : '(root)'))),
  ];
  return fields.join(', ');
}

/** Reads and validates a share file. Throws TrusteeFileError naming the path and fields only. */
export async function readTrusteeShareFile(path: string): Promise<TrusteeShareFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new TrusteeFileError(`cannot read trustee share file ${path} (${errnoText(error)})`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    // The parser's message quotes the input: never pass it on.
    throw new TrusteeFileError(`trustee share file ${path} is not valid JSON`);
  }
  const result = TrusteeShareFileSchema.safeParse(json);
  if (!result.success) {
    throw new TrusteeFileError(
      `trustee share file ${path} is invalid (fields: ${invalidFields(result.error.issues)})`,
    );
  }
  return result.data;
}

/** Writes a new share file: exclusive create (never overwrites), owner-only mode. */
export async function writeTrusteeShareFile(path: string, share: TrusteeShareFile): Promise<void> {
  const parsed = TrusteeShareFileSchema.safeParse(share);
  if (!parsed.success) {
    throw new TrusteeFileError(
      `refusing to write an invalid share file (fields: ${invalidFields(parsed.error.issues)})`,
    );
  }
  await writeFile(path, JSON.stringify(parsed.data, null, 2) + '\n', {
    flag: 'wx',
    mode: SHARE_FILE_MODE,
  });
}

/** Writes a new public key file (exactly a TrusteePublicKey): exclusive create. */
export async function writeTrusteePublicFile(
  path: string,
  key: TrusteePublicKeyWire,
): Promise<void> {
  const parsed = TrusteePublicKeySchema.parse(key);
  await writeFile(path, JSON.stringify(parsed, null, 2) + '\n', {
    flag: 'wx',
    mode: PUBLIC_FILE_MODE,
  });
}

/** Best-effort removal of files this run created (after a failure part-way through). */
export async function removeCreated(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    try {
      await rm(path, { force: true });
    } catch {
      // nothing more to do: the caller reports the original error
    }
  }
}
