// npm run admin:bootstrap -- --tier <countyId|federal> [--config <path>] [--env-file <path> | --no-env-file]
//
// County tier: creates a registrar and prints a one-time registrar enrollment code (spec 10.4).
// Federal tier: creates an election admin and prints a one-time admin enrollment code (Phase 3
// spec 12.2). State tiers have neither (refused).
// The database URL is found exactly like the launcher finds it (DATABASE_URL_<TIER>, real
// environment over the env file). Nothing secret is printed except the code itself; the database
// URL never is.
//
// The code is stored under the tier's keyed hash (DESIGN 6), so the command also loads the tier's
// signing key the way the launcher does (TIER_SIGNING_KEY_<TIER>, else keys/<tier>.key in
// VS_KEYS_DIR or the default keys dir) and checks it against the config's publicKey: a code hashed
// with another key would never work. No key material is printed.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { envSuffix, findTier } from '@vs/shared';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_KEYS_DIR,
  loadJurisdictionsConfig,
  REPO_ROOT,
} from '@vs/shared/node';
import { createPool, loadTierIdentity, type TierIdentity } from '@vs/server-core';
import { bootstrapAdmin, bootstrapRegistrar } from '@vs/server-core/auth';

const PREFIX = 'admin:bootstrap:';
export const DEFAULT_CODE_TTL_MS = 900_000;
const TTL_MIN_MS = 1_000;
const TTL_MAX_MS = 86_400_000;

type Line = (line: string) => void;

const USAGE =
  'usage: npm run admin:bootstrap -- --tier <countyId|federal> [--config <path>] [--env-file <path> | --no-env-file]';

function readEnvFile(path: string, err: Line): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      err(`${PREFIX} warning: env file ${path} not found; using the environment only`);
      return {};
    }
    throw error;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parseEnv(text))) if (typeof v === 'string') out[k] = v;
  return out;
}

function codeTtlMs(value: string | undefined, err: Line): number {
  if (value === undefined || value === '') return DEFAULT_CODE_TTL_MS;
  const n = /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
  if (Number.isInteger(n) && n >= TTL_MIN_MS && n <= TTL_MAX_MS) return n;
  err(
    `${PREFIX} warning: ignoring ENROLLMENT_CODE_TTL_MS (must be an integer from ${TTL_MIN_MS} to ${TTL_MAX_MS}); using ${DEFAULT_CODE_TTL_MS}`,
  );
  return DEFAULT_CODE_TTL_MS;
}

function clockTime(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function inMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Removes every occurrence of `secret` (and of its password part, if it is a URL). */
function redact(message: string, secret: string): string {
  let out = message.split(secret).join('<database url>');
  try {
    const password = decodeURIComponent(new URL(secret).password);
    if (password !== '') out = out.split(password).join('<password>');
  } catch {
    // not a URL: nothing more to hide
  }
  return out;
}

/**
 * Runs the command; returns the process exit code. `out` receives the stdout lines, `err` the
 * warnings and errors (default: console.error).
 */
export async function runBootstrap(
  argv: string[],
  env: Record<string, string | undefined>,
  out: Line,
  err: Line = (line) => console.error(line),
): Promise<number> {
  let values: {
    tier?: string | undefined;
    config?: string | undefined;
    'env-file'?: string | undefined;
    'no-env-file'?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        tier: { type: 'string' },
        config: { type: 'string' },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    err(`${PREFIX} ${(error as Error).message}`);
    err(USAGE);
    return 1;
  }
  if (values.tier === undefined || values.tier === '') {
    err(`${PREFIX} --tier <countyId|federal> is required`);
    return 1;
  }
  if (values['no-env-file'] === true && values['env-file'] !== undefined) {
    err(`${PREFIX} --env-file and --no-env-file cannot be combined`);
    return 1;
  }

  const tierId = values.tier;
  let tierName: string;
  let tierKind: 'county' | 'federal';
  let tierPublicKey: string | null;
  try {
    const cfg = loadJurisdictionsConfig(resolve(values.config ?? DEFAULT_CONFIG_PATH));
    const tier = findTier(cfg, tierId);
    if (tier === undefined) {
      err(`${PREFIX} unknown tier "${tierId}"`);
      return 1;
    }
    if (tier.kind === 'state') {
      err(`${PREFIX} state tiers have no admins or registrars`);
      return 1;
    }
    tierName = tier.name;
    tierKind = tier.kind;
    tierPublicKey = tier.publicKey;
  } catch (error) {
    err(`${PREFIX} ${(error as Error).message}`);
    return 1;
  }

  let fileEnv: Record<string, string>;
  try {
    fileEnv =
      values['no-env-file'] === true
        ? {}
        : readEnvFile(resolve(values['env-file'] ?? join(REPO_ROOT, '.env')), err);
  } catch (error) {
    err(`${PREFIX} cannot read the env file: ${(error as Error).message}`);
    return 1;
  }
  // Real environment variables win over the file.
  const merged: Record<string, string | undefined> = { ...fileEnv, ...env };
  const urlVar = `DATABASE_URL_${envSuffix(tierId)}`;
  const databaseUrl = merged[urlVar];
  if (databaseUrl === undefined || databaseUrl === '') {
    err(`${PREFIX} ${urlVar} is not set (in the environment or the env file)`);
    return 1;
  }
  const ttlMs = codeTtlMs(merged.ENROLLMENT_CODE_TTL_MS, err);

  // The tier's identity hashes the code (it never leaves this process; nothing of it is printed).
  let identity: TierIdentity;
  try {
    const envSecretKey = merged[`TIER_SIGNING_KEY_${envSuffix(tierId)}`];
    identity = await loadTierIdentity({
      tierId,
      kind: tierKind,
      keysDir: resolve(merged.VS_KEYS_DIR || DEFAULT_KEYS_DIR),
      envSecretKey: envSecretKey === undefined || envSecretKey === '' ? null : envSecretKey,
      expectedPublicKey: tierPublicKey,
      warn: (m) => err(`${PREFIX} warning: ${m}`),
    });
  } catch (error) {
    err(`${PREFIX} cannot load the signing key of ${tierId}: ${(error as Error).message}`);
    return 1;
  }

  const pool = createPool(databaseUrl, 1);
  try {
    if (tierKind === 'federal') {
      const result = await bootstrapAdmin(pool, { codeTtlMs: ttlMs, codeHasher: identity });
      out(`Election admin enrollment code for ${tierName}: ${result.code}`);
      out(`It expires at ${clockTime(result.expiresAt)} (in ${inMinutes(ttlMs)}) and works once.`);
      out(`Open the website's /enroll page, choose "Federal election office" and enter the code.`);
      return 0;
    }
    const result = await bootstrapRegistrar(pool, {
      countyId: tierId,
      codeTtlMs: ttlMs,
      codeHasher: identity,
    });
    out(`Registrar enrollment code for ${tierName}: ${result.code}`);
    out(`It expires at ${clockTime(result.expiresAt)} (in ${inMinutes(ttlMs)}) and works once.`);
    out(`Open the website's /enroll page, choose ${tierName} and enter the code.`);
    return 0;
  } catch (error) {
    err(`${PREFIX} ${redact((error as Error).message, databaseUrl)}`);
    return 1;
  } finally {
    await pool.end();
  }
}
