// `npm run trustee:decrypt` (Phase 5b spec 7.7; DESIGN 8.6, 12): a trustee's decryption shares for
// the count.
//
//   npm run trustee:decrypt -- --share <file> --federal <baseUrl> [--out <dir>]
//                              [--tier-url <tierId>=<baseUrl> ...] [--config <path>]
//
// Before the trustee's secret touches anything, in this order (first failure wins):
//   1. the share file (errors name the path and fields only, never its contents);
//   2. federal's election detail: the manifest checks of trustee:check (signed by the federal key
//      pinned in config, consistent with config, this trustee's own key in it, the secret matching
//      it: a substituted key is `key_substituted`);
//   3. federal's lifecycle records, verified as a chain under the pinned key: record 5 (TALLYING)
//      must be there (`not_tallying`);
//   4. federal's count view: the signed count basis, fully verified (checkCountBasis: the pinned
//      key, this election, the manifest, record 5, the two-of-three rule, the agreed totals);
//   5. every state and county's GET /results: a tier that accepted ANOTHER basis is federal
//      equivocating (`basis_equivocation`); a tier that agrees with the basis for some county but
//      refused it is a dispute (`basis_disputed`); a tier that agrees with the basis must have
//      re-checked and accepted it (else exit 1: run again later). Tiers the basis treats as odd
//      for every county are only warned about.
// Then one share per target of the basis (every option row of every counted county's agreed
// totals): D = s·α with its Chaum-Pedersen proof, written to <trusteeId>.shares.json (exclusive
// create, 0644). The election admin uploads that file. The secret and the share values are never
// printed. The simulator calls runDecrypt (the same code) for its Count job.
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  computeDecryptionShare,
  decodeNonIdentityPoint,
  decodeScalar,
  encodePoint,
  mulBase,
} from '@vs/crypto/ballot';
import { basisShareTargets, checkCountBasis, verifyElectionRecordChain } from '@vs/crypto/election';
import {
  agreeingTiers,
  CountViewSchema,
  listTiers,
  TierResultsSchema,
  TRUSTEE_SHARES_FORMAT,
  TrusteeSharesFileSchema,
  type CountBasis,
  type ElectionManifest,
  type TrusteeShareFile,
  type TrusteeSharesFile,
} from '@vs/shared';
import {
  CheckFailure,
  fail,
  fetchFederalDetail,
  fetchPublicJson,
  ioError,
  loadConfig,
  parseTierUrls,
  tierUrl,
  verifyTrusteeManifest,
} from './cli.js';
import {
  invalidFields,
  pathExists,
  PUBLIC_FILE_MODE,
  readTrusteeShareFile,
  TRUSTEE_DIR_MODE,
  TrusteeFileError,
} from './share-file.js';

export const SHARES_FILE_SUFFIX = '.shares.json';

export interface DecryptOptions {
  fetch?: typeof fetch;
  now?: () => Date;
}

const DECRYPT = 'trustee:decrypt:';
const USAGE =
  'usage: npm run trustee:decrypt -- --share <file> --federal <baseUrl> [--out <dir>] [--tier-url <tierId>=<baseUrl> ...] [--config <path>]';

/** The trustee's shares for every target of the basis, in target order. */
export function computeTrusteeShares(input: {
  share: TrusteeShareFile;
  manifest: ElectionManifest;
  basis: CountBasis;
  basisHash: string;
  now: Date;
}): TrusteeSharesFile {
  const { share, manifest, basis } = input;
  if (share.electionId !== manifest.electionId || basis.electionId !== manifest.electionId) {
    throw new RangeError('the share, the manifest and the basis are for different elections');
  }
  const mine = manifest.trustees.find((t) => t.trusteeId === share.trusteeId);
  if (mine === undefined) {
    throw new RangeError(`the manifest has no key for trustee ${share.trusteeId}`);
  }
  const secret = decodeScalar(share.secretScalar);
  if (encodePoint(mulBase(secret)) !== mine.publicKey) {
    throw new RangeError(`the secret does not match the manifest key of ${share.trusteeId}`);
  }
  const targets = basisShareTargets(basis);
  if (targets.length === 0) throw new RangeError('no county has ballots in the count basis');
  const jointKey = decodeNonIdentityPoint(manifest.jointKey);
  const shares = targets.map((t) =>
    computeDecryptionShare({
      electionId: manifest.electionId,
      jointKey,
      trusteeId: share.trusteeId,
      secret,
      countyId: t.countyId,
      contestId: t.contestId,
      optionId: t.optionId,
      ciphertext: t.ciphertext,
    }),
  );
  return TrusteeSharesFileSchema.parse({
    format: TRUSTEE_SHARES_FORMAT,
    electionId: manifest.electionId,
    trusteeId: share.trusteeId,
    basisHash: input.basisHash,
    shares,
    createdAt: input.now.toISOString(),
  });
}

/** A county whose counted totals hold at most this many ballots is called out before decrypting:
 *  its result shows how those few voters voted. */
export const SMALL_COUNT_WARNING = 2;

/**
 * What a trustee should see before decrypting (Phase 5b review F2): every county counted from two of
 * three databases, naming the outvoted tier and both ballot counts, and every counted county whose
 * totals hold very few ballots. Two colluding tiers can outvote an honest third and choose the
 * ciphertexts the trustees decrypt, down to one ballot; these lines are a speed bump, not a guarantee.
 */
export function basisDisclosures(basis: CountBasis): string[] {
  const lines: string[] = [];
  for (const c of basis.counties) {
    if (c.outcome === 'withheld' || c.agreed === null) continue;
    const agreedCount = c.agreed.ballotCount;
    if (c.outcome === 'two_of_three') {
      const odd = c.observations.find((o) => o.tier === c.oddTier);
      const oddText =
        odd !== undefined && odd.status === 'ok' && odd.digest !== null
          ? `${odd.digest.ballotCount} ballot(s)`
          : `no snapshot (${odd?.status ?? 'unknown'})`;
      lines.push(
        `${c.countyId} is counted from two of three databases: ${agreedCount} ballot(s) agreed, the outvoted ${String(c.oddTier)} held ${oddText}. If the two agreeing tiers colluded, they chose what you decrypt.`,
      );
    }
    if (agreedCount > 0 && agreedCount <= SMALL_COUNT_WARNING) {
      lines.push(
        `${c.countyId}'s counted totals hold only ${agreedCount} ballot(s): its decrypted result shows how ${agreedCount === 1 ? 'that one voter' : 'those voters'} voted.`,
      );
    }
  }
  return lines;
}

/** Reads and validates a .shares.json (errors name the path and fields only). */
export async function readTrusteeSharesFile(path: string): Promise<TrusteeSharesFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new TrusteeFileError(
      `cannot read decryption shares file ${path} (${typeof code === 'string' ? code : 'read failed'})`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new TrusteeFileError(`decryption shares file ${path} is not valid JSON`);
  }
  const result = TrusteeSharesFileSchema.safeParse(json);
  if (!result.success) {
    throw new TrusteeFileError(
      `decryption shares file ${path} is invalid (fields: ${invalidFields(result.error.issues)})`,
    );
  }
  return result.data;
}

/**
 * Exclusive create (never overwrites; EEXIST when `path` exists), mode 0644, JSON + '\n'. Atomic: the
 * JSON is written to a temp file in the same folder and then hard-linked into place, so a stop or a
 * full disk mid-write never leaves a truncated <trustee>.shares.json behind (review F6). Where the
 * file system has no hard links, an existence check plus rename is used instead.
 */
export async function writeTrusteeSharesFile(path: string, file: TrusteeSharesFile): Promise<void> {
  const parsed = TrusteeSharesFileSchema.safeParse(file);
  if (!parsed.success) {
    throw new TrusteeFileError(
      `refusing to write an invalid decryption shares file (fields: ${invalidFields(parsed.error.issues)})`,
    );
  }
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(parsed.data, null, 2) + '\n', {
    flag: 'wx',
    mode: PUBLIC_FILE_MODE,
  });
  try {
    try {
      await link(temp, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV') {
        throw error;
      }
      if (await pathExists(path)) {
        throw Object.assign(new Error(`${path} exists`), { code: 'EEXIST' });
      }
      await rename(temp, path);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** 0 = written (or nothing to decrypt); 1 = usage, config, I/O or network error, or a tier that has
 *  not confirmed the basis yet; 2 = refused (manifest, key, basis, equivocation, dispute). */
export async function runDecrypt(
  argv: string[],
  out: (line: string) => void,
  err: (line: string) => void = (line) => console.error(line),
  options: DecryptOptions = {},
): Promise<number> {
  let values: {
    share?: string | undefined;
    federal?: string | undefined;
    out?: string | undefined;
    'tier-url'?: string[] | undefined;
    config?: string | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        share: { type: 'string' },
        federal: { type: 'string' },
        out: { type: 'string' },
        'tier-url': { type: 'string', multiple: true },
        config: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    err(`${DECRYPT} ${(error as Error).message}`);
    err(USAGE);
    return 1;
  }
  if (values.share === undefined || values.share === '') {
    err(`${DECRYPT} --share <file> is required`);
    err(USAGE);
    return 1;
  }
  if (values.federal === undefined || values.federal === '') {
    err(`${DECRYPT} --federal <baseUrl> is required`);
    err(USAGE);
    return 1;
  }
  const federalUrl = values.federal;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? ((): Date => new Date());

  try {
    const cfg = (() => {
      try {
        return loadConfig(values.config);
      } catch (error) {
        throw ioError((error as Error).message);
      }
    })();
    const tierUrls = parseTierUrls(values['tier-url'] ?? [], cfg);

    // 1. The share file.
    const sharePath = resolve(values.share);
    let share: TrusteeShareFile;
    try {
      share = await readTrusteeShareFile(sharePath);
    } catch (error) {
      throw ioError((error as Error).message);
    }
    const electionId = share.electionId;

    // 2. The manifest, exactly as trustee:check checks it.
    const detail = await fetchFederalDetail(federalUrl, electionId, fetchImpl);
    const { check, expected } = verifyTrusteeManifest(cfg, share, detail.manifest);
    const manifest = check.manifest;
    const manifestHash = check.manifestHash;

    // 3. Record 5, from federal's records verified as a chain under the pinned key.
    const chain = verifyElectionRecordChain(detail.records, {
      federalPublicKey: expected.federalPublicKey,
      electionId,
      head: null,
      manifestHash,
    });
    const five = chain.verified.find((v) => v.record.seq === 5);
    if (five === undefined) {
      throw fail(
        'not_tallying',
        chain.ok
          ? `federal has not started the count of ${electionId} (no record 5)`
          : `no verified record 5 for ${electionId} (federal's records are refused: ${chain.reason})`,
      );
    }

    // 4. Federal's signed count basis.
    const viewJson = await fetchPublicJson(
      federalUrl,
      `/elections/${encodeURIComponent(electionId)}/count`,
      'federal',
      '--federal',
      fetchImpl,
    );
    const view = CountViewSchema.safeParse(viewJson);
    if (!view.success) throw ioError("federal's answer is not a count view");
    if (view.data.electionId !== electionId) {
      throw ioError(`federal answered with the count of ${view.data.electionId}`);
    }
    const basisCheck = checkCountBasis(view.data.basis, {
      cfg,
      federalPublicKey: expected.federalPublicKey,
      electionId,
      manifest,
      manifestHash,
      tallyingRecord: { record: five.record, recordHash: five.recordHash },
    });
    if (!basisCheck.ok) {
      throw fail(
        basisCheck.reason,
        `${basisCheck.detail}${basisCheck.countyId === null ? '' : ` (county ${basisCheck.countyId})`}`,
      );
    }
    const { basis, basisHash } = basisCheck;

    // 5. Every state and county re-checked the basis for its own counties.
    const agreeing = agreeingTiers(basis);
    const followers = listTiers(cfg).filter((t) => t.kind !== 'federal');
    const views = await Promise.all(
      followers.map(async (t) => {
        try {
          const json = await fetchPublicJson(
            tierUrl(t, tierUrls),
            `/results?election=${encodeURIComponent(electionId)}`,
            `tier ${t.id}`,
            '--tier-url',
            fetchImpl,
          );
          const parsed = TierResultsSchema.safeParse(json);
          if (!parsed.success) return { tier: t, answer: null, why: 'its answer is not results' };
          if (parsed.data.tier !== t.id || parsed.data.electionId !== electionId) {
            return { tier: t, answer: null, why: `it answered as ${parsed.data.tier}` };
          }
          return { tier: t, answer: parsed.data, why: '' };
        } catch (error) {
          if (!(error instanceof CheckFailure)) throw error;
          return { tier: t, answer: null, why: error.message };
        }
      }),
    );
    const warnings: string[] = [];
    const unconfirmed: string[] = [];
    for (const v of views) {
      const isAgreeing = agreeing.has(v.tier.id);
      if (v.answer === null) {
        if (isAgreeing) unconfirmed.push(`${v.tier.id} did not answer (${v.why})`);
        else warnings.push(`${v.tier.id} did not answer (${v.why}); it is not counted on`);
        continue;
      }
      const b = v.answer.basis;
      if (b.status === 'accepted' && b.basisHash !== basisHash) {
        throw fail(
          'basis_equivocation',
          `federal showed you count basis ${basisHash}, but ${v.tier.id} accepted count basis ${String(b.basisHash)}. Federal signed two different count bases for ${electionId}: do not decrypt`,
        );
      }
      if (b.status === 'refused') {
        if (isAgreeing) {
          throw fail(
            'basis_disputed',
            `${v.tier.id} refused the count basis (${String(b.reason)}), though the basis counts on its database`,
          );
        }
        warnings.push(
          `${v.tier.id} refused the count basis (${String(b.reason)}); the basis treats its database as the odd one`,
        );
        continue;
      }
      if (b.status === 'none' && isAgreeing) {
        unconfirmed.push(`${v.tier.id} has not re-checked the count basis yet`);
      }
    }
    if (unconfirmed.length > 0) {
      throw ioError(
        `the count basis checks passed, but ${unconfirmed.length} tier(s) that the basis counts on have not confirmed it (${unconfirmed.join('; ')}); run again once every tier has re-checked the basis`,
      );
    }
    for (const w of warnings) err(`${DECRYPT} warning: ${w}`);
    // Two tiers that collude can make their own (equal) data the basis and outvote the honest third,
    // which then looks like the odd one. They choose what the trustees decrypt, down to a single
    // ballot (THREAT_MODEL S25 under two of three). The trustee cannot tell which side is honest, so
    // every outvoted database and every tiny count is shown before the shares are written.
    for (const line of basisDisclosures(basis)) err(`${DECRYPT} warning: ${line}`);

    // 6. Anything to decrypt?
    const n = (o: string): number => basis.counties.filter((c) => c.outcome === o).length;
    const summary = `${n('agreed')} agreed, ${n('two_of_three')} two of three, ${n('withheld')} withheld`;
    const targets = basisShareTargets(basis);
    if (targets.length === 0) {
      out('nothing to decrypt: no county has ballots in the count basis');
      out(`  count basis ${basisHash}: ${summary}.`);
      return 0;
    }

    // 7. The shares, written once.
    const dir =
      values.out !== undefined && values.out !== '' ? resolve(values.out) : dirname(sharePath);
    const path = join(dir, `${share.trusteeId}${SHARES_FILE_SUFFIX}`);
    if (await pathExists(path)) throw ioError(`refusing to overwrite ${path}`);
    let file: TrusteeSharesFile;
    try {
      file = computeTrusteeShares({ share, manifest, basis, basisHash, now: now() });
    } catch (error) {
      throw fail('share_mismatch', (error as Error).message);
    }
    try {
      // --out may name a folder that does not exist yet (as with trustee:keygen).
      await mkdir(dir, { recursive: true, mode: TRUSTEE_DIR_MODE });
      await writeTrusteeSharesFile(path, file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw ioError(`refusing to overwrite ${path}`);
      throw ioError(`cannot write ${path} (${typeof code === 'string' ? code : 'write failed'})`);
    }

    // 8. Done.
    const counties = new Set(targets.map((t) => t.countyId)).size;
    out(`OK: ${file.shares.length} decryption shares for ${counties} counties written to ${path}.`);
    out(`  count basis ${basisHash}: ${summary}.`);
    out("  Give this file to the election admin to upload on the website's Election admin page.");
    return 0;
  } catch (error) {
    if (error instanceof CheckFailure) {
      err(`${DECRYPT} ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}
