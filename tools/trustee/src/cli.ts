// The trustee CLI (Phase 3 spec 13; DESIGN 8.2): the key ceremony from a trustee's side.
//
//   npm run trustee:keygen -- --election <id> (--trustee <trusteeId> | --all) [--out <dir>] [--config <path>]
//     Generates the trustee's key share s_i for one election with a proof of knowledge (PoK) of
//     it, writes the secret share (flag wx, mode 0600, in a 0700 folder) and the public key file
//     the federal admin uploads. Trustee ids are config.trustees (their own list, not the tiers);
//     `--all` does it for every configured trustee (one custodian in the demo, THREAT_MODEL R-11).
//     The secret never appears in any output.
//
//   npm run trustee:check -- --share <file> (--manifest <file> [--tiers] | --federal <baseUrl>)
//                            [--tier-url <tierId>=<baseUrl> ...] [--config <path>]
//     Verifies the manifest federal finalized, from this trustee's point of view: signed by the
//     federal key pinned in config (never a key from the answer), consistent with config (its
//     contests the ballot template with some subset of the optional options removed, its trustees
//     the configured trustees in config order), every trustee key with a valid PoK, the joint key
//     their sum, and THIS trustee's key the one in the share file, which matches its secret. That
//     check is how a trustee detects a federal admin who uploaded a key in their name
//     (`key_substituted`).
//     Then (always with --federal, with --manifest only if --tiers is given) it cross-checks every
//     state and county tier: each must hold this very manifest. A dishonest federal (THREAT_MODEL
//     A4) can tell this unsigned CLI from the tiers' signed requests and show each a different
//     manifest it signed; a tier holding, or a federal record binding, another manifest is
//     `manifest_equivocation`. A tier that is unreachable or has not synced yet leaves the check
//     unconfirmed (exit 1: run it again later).
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  decodeScalar,
  encodePoint,
  encodeScalar,
  generateTrusteeKey,
  mulBase,
} from '@vs/crypto/ballot';
import {
  manifestExpectations,
  verifyElectionRecordSignature,
  verifySignedManifest,
  type ManifestExpectations,
} from '@vs/crypto/election';
import {
  ELECTION_ID_RE,
  ElectionDetailSchema,
  listTiers,
  listTrustees,
  TierElectionStatusSchema,
  type ElectionDetail,
  type JurisdictionsConfig,
  type TierInfo,
  type TrusteeShareFile,
} from '@vs/shared';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig, REPO_ROOT } from '@vs/shared/node';
import {
  pathExists,
  readTrusteeShareFile,
  removeCreated,
  TRUSTEE_DIR_MODE,
  trusteeFilePaths,
  writeTrusteePublicFile,
  writeTrusteeShareFile,
  type TrusteeFilePaths,
} from './share-file.js';

export type Line = (line: string) => void;
export interface TrusteeCliOptions {
  fetch?: typeof fetch; // check-manifest --federal (tests inject one)
  now?: () => Date; // createdAt in share files
}

const KEYGEN = 'trustee:keygen:';
const CHECK = 'trustee:check:';
const KEYGEN_USAGE =
  'usage: npm run trustee:keygen -- --election <id> (--trustee <trusteeId> | --all) [--out <dir>] [--config <path>]';
const CHECK_USAGE =
  'usage: npm run trustee:check -- --share <file> (--manifest <file> [--tiers] | --federal <baseUrl>) [--tier-url <tierId>=<baseUrl> ...] [--config <path>]';

export const FEDERAL_TIMEOUT_MS = 10_000;
export const FEDERAL_MAX_BODY_BYTES = 1024 * 1024;

const defaultErr: Line = (line) => console.error(line);

export function loadConfig(path: string | undefined): JurisdictionsConfig {
  return loadJurisdictionsConfig(resolve(path ?? DEFAULT_CONFIG_PATH));
}

// ---------------------------------------------------------------------------------------------
// trustee:keygen

/** 0 = written; 1 = usage, config or I/O error (nothing written). */
export async function runKeygen(
  argv: string[],
  out: Line,
  err: Line = defaultErr,
  options: TrusteeCliOptions = {},
): Promise<number> {
  let values: {
    election?: string | undefined;
    trustee?: string | undefined;
    all?: boolean | undefined;
    out?: string | undefined;
    config?: string | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        election: { type: 'string' },
        trustee: { type: 'string' },
        all: { type: 'boolean', default: false },
        out: { type: 'string' },
        config: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    err(`${KEYGEN} ${(error as Error).message}`);
    err(KEYGEN_USAGE);
    return 1;
  }

  const electionId = values.election;
  if (electionId === undefined || electionId === '') {
    err(`${KEYGEN} --election <id> is required`);
    err(KEYGEN_USAGE);
    return 1;
  }
  if (!ELECTION_ID_RE.test(electionId)) {
    err(
      `${KEYGEN} invalid election id "${electionId}" (lowercase letters, digits and '-', starting with a letter or digit, at most 64 characters)`,
    );
    return 1;
  }
  const all = values.all === true;
  const one = values.trustee;
  if (all && one !== undefined) {
    err(`${KEYGEN} --trustee and --all cannot be combined`);
    err(KEYGEN_USAGE);
    return 1;
  }
  if (!all && (one === undefined || one === '')) {
    err(`${KEYGEN} one of --trustee <trusteeId> or --all is required`);
    err(KEYGEN_USAGE);
    return 1;
  }

  let trusteeIds: string[];
  try {
    const cfg = loadConfig(values.config);
    // The configured trustees (config.trustees, config order), never the tiers.
    const configured = listTrustees(cfg).map((t) => t.id);
    if (all) {
      trusteeIds = configured;
    } else {
      if (!configured.includes(one as string)) {
        err(`${KEYGEN} "${one}" is not a configured trustee (one of: ${configured.join(', ')})`);
        return 1;
      }
      trusteeIds = [one as string];
    }
  } catch (error) {
    err(`${KEYGEN} ${(error as Error).message}`);
    return 1;
  }

  const dir =
    values.out !== undefined && values.out !== ''
      ? resolve(values.out)
      : join(REPO_ROOT, 'trustees', electionId);
  const targets = new Map<string, TrusteeFilePaths>();
  try {
    for (const id of trusteeIds) targets.set(id, trusteeFilePaths(dir, id));
    // Check every target before writing anything: an existing share is never replaced, and a
    // partial run never leaves half a ceremony behind.
    for (const paths of targets.values()) {
      for (const path of [paths.share, paths.pub]) {
        if (await pathExists(path)) {
          err(`${KEYGEN} refusing to overwrite ${path}`);
          return 1;
        }
      }
    }
    await mkdir(dir, { recursive: true, mode: TRUSTEE_DIR_MODE });
  } catch (error) {
    err(`${KEYGEN} ${(error as Error).message}`);
    return 1;
  }

  const now = options.now ?? ((): Date => new Date());
  const created: string[] = [];
  const report: string[] = [];
  try {
    for (const [trusteeId, paths] of targets) {
      const kp = generateTrusteeKey(electionId, trusteeId);
      const share: TrusteeShareFile = {
        format: 'vs-trustee-share/v1',
        electionId,
        trusteeId,
        secretScalar: encodeScalar(kp.secret),
        publicKey: kp.json.publicKey,
        createdAt: now().toISOString(),
      };
      await writeTrusteeShareFile(paths.share, share);
      created.push(paths.share);
      await writeTrusteePublicFile(paths.pub, kp.json);
      created.push(paths.pub);
      report.push(
        `Trustee ${trusteeId}, election ${electionId}:`,
        `  secret share: ${paths.share} (keep it offline; never upload or share it)`,
        `  public key:   ${paths.pub} (upload this file on the website's /admin page)`,
      );
    }
  } catch (error) {
    // Undo this run's files so a retry starts clean (nothing written on failure).
    await removeCreated(created);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      err(`${KEYGEN} refusing to overwrite a file that appeared during the run; nothing written`);
    } else {
      // fs error messages name the path and the errno only, never the data being written.
      err(`${KEYGEN} ${(error as Error).message}; nothing written`);
    }
    return 1;
  }
  for (const line of report) out(line);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// trustee:check (check-manifest)

/**
 * A failed check or command: exit 1 (I/O, network, unconfirmed) or 2 (refused). The message has no
 * command prefix; each command prints `<prefix> <message>` (trustee:check:, trustee:decrypt:).
 */
export class CheckFailure extends Error {
  constructor(
    readonly exitCode: 1 | 2,
    message: string,
  ) {
    super(message);
  }
}

/** A refusal (exit 2): `FAILED (<reason>): <detail>`. */
export const fail = (reason: string, detail: string): CheckFailure =>
  new CheckFailure(2, `FAILED (${reason}): ${detail}`);
/** An I/O, network or not-yet-confirmed problem (exit 1). */
export const ioError = (message: string): CheckFailure => new CheckFailure(1, message);

async function readLimited(response: Response, limit: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    throw new Error(`the answer is larger than ${limit} bytes`);
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`the answer is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** GET a public JSON answer (redirects refused, a timeout, a body limit); `who` names the server. */
export async function fetchPublicJson(
  baseUrl: string,
  path: string,
  who: string,
  flag: string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(`${baseUrl.replace(/\/+$/, '')}${path}`);
  } catch {
    throw ioError(`invalid ${flag} URL "${baseUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw ioError(`${flag} must be an http(s) URL, not "${url.protocol}"`);
  }
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(FEDERAL_TIMEOUT_MS),
    });
  } catch (error) {
    throw ioError(`${who} is unreachable at ${url.origin}: ${(error as Error).message}`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw ioError(`${who} answered HTTP ${response.status} for ${url.pathname}`);
  }
  let text: string;
  try {
    text = await readLimited(response, FEDERAL_MAX_BODY_BYTES);
  } catch (error) {
    throw ioError(`${who}'s answer could not be read: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw ioError(`${who}'s answer is not JSON`);
  }
}

export type FinalizedDetail = ElectionDetail & {
  manifest: NonNullable<ElectionDetail['manifest']>;
};

/** Federal's public election detail; its manifest must be finalized. */
export async function fetchFederalDetail(
  baseUrl: string,
  electionId: string,
  fetchImpl: typeof fetch,
): Promise<FinalizedDetail> {
  const json = await fetchPublicJson(
    baseUrl,
    `/elections/${encodeURIComponent(electionId)}`,
    'federal',
    '--federal',
    fetchImpl,
  );
  const parsed = ElectionDetailSchema.safeParse(json);
  if (!parsed.success) throw ioError("federal's answer is not an election detail");
  const detail = parsed.data;
  if (detail.manifest === null) {
    throw fail('not_finalized', `federal has not finalized the manifest for ${electionId} yet`);
  }
  return { ...detail, manifest: detail.manifest };
}

/** `--tier-url <tierId>=<baseUrl>` values, by tier id (states and counties only). */
export function parseTierUrls(
  values: readonly string[],
  cfg: JurisdictionsConfig,
): Map<string, string> {
  const followers = new Set(
    listTiers(cfg)
      .filter((t) => t.kind !== 'federal')
      .map((t) => t.id),
  );
  const urls = new Map<string, string>();
  for (const value of values) {
    const at = value.indexOf('=');
    const id = at > 0 ? value.slice(0, at) : '';
    const url = at > 0 ? value.slice(at + 1) : '';
    if (id === '' || url === '') {
      throw ioError(`--tier-url expects <tierId>=<baseUrl>, got "${value}"`);
    }
    if (!followers.has(id)) {
      throw ioError(`--tier-url: "${id}" is not a state or county tier in config`);
    }
    if (urls.has(id)) throw ioError(`--tier-url: ${id} is given twice`);
    urls.set(id, url);
  }
  return urls;
}

/** A tier's base URL: --tier-url, else its public URL, else its local dev port. */
export function tierUrl(tier: TierInfo, overrides: ReadonlyMap<string, string>): string {
  return overrides.get(tier.id) ?? tier.publicUrl ?? `http://127.0.0.1:${tier.devPort}`;
}

type TierView =
  | { tierId: string; verdict: 'same' }
  | { tierId: string; verdict: 'unconfirmed' | 'equivocation'; why: string };

/**
 * One state or county tier's view of the election (GET /election-status/<id>), compared with the
 * manifest this trustee checked. Its lastRecord is verified under the pinned federal key: a record
 * federal signed that binds another manifest is federal's own evidence of equivocation.
 */
async function tierView(
  tier: TierInfo,
  baseUrl: string,
  input: { electionId: string; manifestHash: string; federalPublicKey: string },
  fetchImpl: typeof fetch,
): Promise<TierView> {
  const unconfirmed = (why: string): TierView => ({ tierId: tier.id, verdict: 'unconfirmed', why });
  const equivocation = (why: string): TierView => ({
    tierId: tier.id,
    verdict: 'equivocation',
    why,
  });
  let json: unknown;
  try {
    json = await fetchPublicJson(
      baseUrl,
      `/election-status/${encodeURIComponent(input.electionId)}`,
      `tier ${tier.id}`,
      '--tier-url',
      fetchImpl,
    );
  } catch (error) {
    if (!(error instanceof CheckFailure)) throw error;
    return unconfirmed(error.message);
  }
  const parsed = TierElectionStatusSchema.safeParse(json);
  if (!parsed.success) return unconfirmed(`tier ${tier.id}'s answer is not an election status`);
  const status = parsed.data;
  if (status.tier !== tier.id || status.electionId !== input.electionId) {
    return unconfirmed(`${baseUrl} answered as tier ${status.tier} for ${status.electionId}`);
  }
  if (status.lastRecord !== null) {
    const sig = verifyElectionRecordSignature(status.lastRecord, input.federalPublicKey);
    if (!sig.ok) return unconfirmed(`tier ${tier.id}'s federal record is refused (${sig.reason})`);
    if (sig.record.electionId !== input.electionId) {
      return unconfirmed(`tier ${tier.id}'s federal record is for ${sig.record.electionId}`);
    }
    if (sig.record.manifestHash !== null && sig.record.manifestHash !== input.manifestHash) {
      return equivocation(
        `federal signed record ${sig.record.seq} (${sig.record.to}) held by tier ${tier.id} for manifest ${sig.record.manifestHash}`,
      );
    }
  }
  if (status.manifestHash === null) return unconfirmed(`tier ${tier.id} has no manifest yet`);
  if (status.manifestHash !== input.manifestHash) {
    return equivocation(`tier ${tier.id} verified and stored manifest ${status.manifestHash}`);
  }
  return { tierId: tier.id, verdict: 'same' };
}

/**
 * Federal's own lifecycle records (--federal): a record it signed that binds a manifest must bind
 * the one it showed this trustee. Records that do not verify are not federal's statements.
 */
function federalRecordConflicts(
  detail: FinalizedDetail,
  manifestHash: string,
  federalPublicKey: string,
): string[] {
  const found: string[] = [];
  for (const signed of detail.records) {
    const sig = verifyElectionRecordSignature(signed, federalPublicKey);
    if (!sig.ok || sig.record.electionId !== detail.electionId) continue;
    if (sig.record.manifestHash !== null && sig.record.manifestHash !== manifestHash) {
      found.push(
        `federal's own record ${sig.record.seq} (${sig.record.to}) binds manifest ${sig.record.manifestHash}`,
      );
    }
  }
  return found;
}

async function readManifestFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(resolve(path), 'utf8');
  } catch (error) {
    throw ioError(`cannot read manifest file ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw ioError(`manifest file ${path} is not valid JSON`);
  }
}

/**
 * The manifest checks of trustee:check, shared with trustee:decrypt: config's expectations (the
 * federal key pinned in config), the signed manifest, this trustee's own key in it (a federal admin
 * who uploaded a key in this trustee's name is `key_substituted`) and the share's secret matching
 * that key. Throws CheckFailure (exit 1 for a config problem, 2 for a refusal).
 */
export function verifyTrusteeManifest(
  cfg: JurisdictionsConfig,
  share: TrusteeShareFile,
  signed: unknown,
): {
  check: Extract<ReturnType<typeof verifySignedManifest>, { ok: true }>;
  expected: ManifestExpectations;
  index: number;
} {
  let expected: ManifestExpectations;
  try {
    expected = manifestExpectations(cfg, share.electionId);
  } catch (error) {
    throw ioError((error as Error).message);
  }
  const check = verifySignedManifest(signed, expected);
  if (!check.ok) throw fail(check.reason, check.detail);
  const trustees = check.manifest.trustees;
  const index = trustees.findIndex((t) => t.trusteeId === share.trusteeId);
  const mine = trustees[index];
  if (mine === undefined) {
    throw fail('key_missing', `the manifest has no key for trustee ${share.trusteeId}`);
  }
  if (mine.publicKey !== share.publicKey) {
    throw fail(
      'key_substituted',
      `the manifest holds a different key for ${share.trusteeId}: someone replaced your key`,
    );
  }
  let derived: string | null;
  try {
    derived = encodePoint(mulBase(decodeScalar(share.secretScalar)));
  } catch {
    derived = null;
  }
  if (derived !== share.publicKey) {
    throw fail(
      'share_mismatch',
      `the secret in the share file does not match its public key ${share.publicKey}`,
    );
  }
  return { check, expected, index };
}

/**
 * 0 = manifest OK for this trustee (and, when cross-checked, held by every state and county);
 * 1 = usage, config, I/O or network error, or a cross-check that could not be completed;
 * 2 = manifest refused (including manifest_equivocation).
 */
export async function runCheckManifest(
  argv: string[],
  out: Line,
  err: Line = defaultErr,
  options: TrusteeCliOptions = {},
): Promise<number> {
  let values: {
    share?: string | undefined;
    manifest?: string | undefined;
    federal?: string | undefined;
    tiers?: boolean | undefined;
    'tier-url'?: string[] | undefined;
    config?: string | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        share: { type: 'string' },
        manifest: { type: 'string' },
        federal: { type: 'string' },
        tiers: { type: 'boolean', default: false },
        'tier-url': { type: 'string', multiple: true },
        config: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    err(`${CHECK} ${(error as Error).message}`);
    err(CHECK_USAGE);
    return 1;
  }
  if (values.share === undefined || values.share === '') {
    err(`${CHECK} --share <file> is required`);
    err(CHECK_USAGE);
    return 1;
  }
  const hasManifest = values.manifest !== undefined && values.manifest !== '';
  const hasFederal = values.federal !== undefined && values.federal !== '';
  if (hasManifest === hasFederal) {
    err(`${CHECK} exactly one of --manifest <file> or --federal <baseUrl> is required`);
    err(CHECK_USAGE);
    return 1;
  }
  // The tier cross-check is what detects an equivocating federal: always on with --federal.
  const crossCheck = hasFederal || values.tiers === true;
  const tierUrlArgs = values['tier-url'] ?? [];
  if (!crossCheck && tierUrlArgs.length > 0) {
    err(`${CHECK} --tier-url needs --federal or --tiers`);
    err(CHECK_USAGE);
    return 1;
  }
  const fetchImpl = options.fetch ?? fetch;

  try {
    const cfg = (() => {
      try {
        return loadConfig(values.config);
      } catch (error) {
        throw ioError((error as Error).message);
      }
    })();
    const tierUrls = parseTierUrls(tierUrlArgs, cfg);

    // 1. The share (errors name the path and fields only).
    let share: TrusteeShareFile;
    try {
      share = await readTrusteeShareFile(resolve(values.share));
    } catch (error) {
      throw ioError((error as Error).message);
    }

    // 2. The signed manifest, from a file or from federal's public API.
    const detail = hasFederal
      ? await fetchFederalDetail(values.federal as string, share.electionId, fetchImpl)
      : null;
    const signed =
      detail !== null ? detail.manifest : await readManifestFile(values.manifest as string);

    // 3-4. What config says the manifest must be (the federal key pinned in config), then the
    //      checks, first failure wins.
    const { check, expected, index } = verifyTrusteeManifest(cfg, share, signed);
    const trustees = check.manifest.trustees;

    // 5. Is this the manifest everyone else holds? Federal's own signed records first, then every
    //    state and county (each verified it independently and stored it at KEY_CEREMONY).
    const followers = listTiers(cfg).filter((t) => t.kind !== 'federal');
    if (crossCheck) {
      const conflicts =
        detail === null
          ? []
          : federalRecordConflicts(detail, check.manifestHash, expected.federalPublicKey);
      const views = await Promise.all(
        followers.map((t) =>
          tierView(
            t,
            tierUrl(t, tierUrls),
            {
              electionId: share.electionId,
              manifestHash: check.manifestHash,
              federalPublicKey: expected.federalPublicKey,
            },
            fetchImpl,
          ),
        ),
      );
      for (const v of views) if (v.verdict === 'equivocation') conflicts.push(v.why);
      if (conflicts.length > 0) {
        throw fail(
          'manifest_equivocation',
          `federal showed you manifest ${check.manifestHash}, but ${conflicts.join('; ')}. Federal signed two different manifests for ${share.electionId}: do not open the election`,
        );
      }
      const open = views.filter((v) => v.verdict === 'unconfirmed');
      if (open.length > 0) {
        throw ioError(
          `the manifest checks passed, but ${open.length} of ${followers.length} tiers could not confirm they hold manifest ${check.manifestHash} (${open
            .map((v) => (v.verdict === 'unconfirmed' ? v.why : v.tierId))
            .join('; ')}); run the check again once every tier has synced`,
        );
      }
    }

    const n = trustees.length;
    out(`OK: the manifest for ${share.electionId} is signed by the federal key pinned in config.`);
    out(`  manifest hash: ${check.manifestHash}`);
    out(
      `  your key (${share.trusteeId}) is trustee ${index + 1} of ${n} and matches your secret share.`,
    );
    out(
      `  the joint key is the sum of all ${n} trustee keys, each with a valid proof of knowledge.`,
    );
    if (crossCheck) {
      out(
        `  all ${followers.length} state and county tiers hold this same manifest (no equivocation by federal).`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof CheckFailure) {
      err(`${CHECK} ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}
