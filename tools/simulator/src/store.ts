// sim-data/ (DESIGN 9, 20; Phase 4a spec 4.12): the simulator's private state. It holds the
// simulator's own passkeys (admin, registrars), every simulated voter's status token and passkey,
// each randomized election's popularity, and grants.json: how many registrar and admin accounts
// visitors were given (counts only; hosting spec 4.4), and votes/<electionId>/<countyId>.json:
// Simulate voting's turnout, selection, each voter's separate voting passkey (a secret) and
// ground-truth tally counts (Phase 4b spec 6.2). The folder is 0700 and every file 0600, written
// atomically (a temp file created with flag wx and mode 0600 in the same folder, then renamed);
// it is gitignored and never printed. Errors name the path and the invalid fields only, never a
// value, because the values are secrets.
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  B64u32Schema,
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  MAX_OPTION_REFS,
  OptionIdSchema,
  OptionRefSchema,
  ContestIdSchema,
  SeqSchema,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTE,
  SIM_VOTER_IDENTITY_OFFSET,
  StatusTokenSchema,
  TierIdSchema,
  UuidSchema,
  ApplicationReasonSchema,
  b64uString,
} from '@vs/shared';
import { PERSISTED_PASSKEY_FORMAT } from '@vs/virtual-authenticator';

export const SIM_STATE_FORMAT = 'vs-sim-state/v1';
export const SIM_VOTERS_FORMAT = 'vs-sim-voters/v1';
export const SIM_ELECTION_FORMAT = 'vs-sim-election/v1';
export const SIM_GRANTS_FILE_FORMAT = 'vs-sim-grants/v1';
export const SIM_ISSUED_CODES_FORMAT = 'vs-sim-issued-codes/v1';
export const SIM_VOTES_FORMAT = 'vs-sim-votes/v1';
/** At most this many entries in issued-codes.json (as many as code requests are remembered). */
export const SIM_ISSUED_CODES_MAX = 2000;
export const SIM_DIR_MODE = 0o700;
export const SIM_FILE_MODE = 0o600;

export const PersistedCredentialSchema = z.strictObject({
  format: z.literal(PERSISTED_PASSKEY_FORMAT),
  credentialId: b64uString(22, 1366),
  rpId: z.string().min(1).max(253),
  userHandle: b64uString(1, 86),
  publicKeyCose: b64uString(1, 342),
  signCount: z.int().min(0).max(0xffffffff),
  secretKey: b64uString(43, 43),
});

export const SimActorSchema = z.strictObject({
  credentials: z.array(PersistedCredentialSchema).min(1).max(10),
});

export const SimStateFileSchema = z.strictObject({
  format: z.literal(SIM_STATE_FORMAT),
  instanceId: z.string().min(1).max(64),
  createdAt: IsoTimestampSchema,
  admin: SimActorSchema.nullable(),
  registrars: z.record(TierIdSchema, SimActorSchema),
});

export const SimVoterStatusSchema = z.enum([
  'submitted',
  'pending_federal',
  'registered',
  'enrolled',
  'rejected',
  'pending_review',
  'failed',
]);

export const SimVoterSchema = z
  .strictObject({
    k: z
      .int()
      .min(0)
      .max(SIM_MAX_VOTERS_PER_COUNTY - 1),
    identityIndex: z.int(), // SIM_VOTER_IDENTITY_OFFSET + k: the identity is derived, not stored
    applicationId: UuidSchema,
    statusToken: StatusTokenSchema,
    status: SimVoterStatusSchema,
    reason: ApplicationReasonSchema.nullable(),
    credential: PersistedCredentialSchema.nullable(),
    updatedAt: IsoTimestampSchema,
  })
  .refine((v) => v.identityIndex === SIM_VOTER_IDENTITY_OFFSET + v.k, {
    path: ['identityIndex'],
    message: 'identityIndex must be SIM_VOTER_IDENTITY_OFFSET + k',
  })
  .refine((v) => (v.credential !== null) === (v.status === 'enrolled'), {
    path: ['credential'],
    message: 'a credential is stored exactly for an enrolled voter',
  });

export const SimVotersFileSchema = z
  .strictObject({
    format: z.literal(SIM_VOTERS_FORMAT),
    countyId: TierIdSchema,
    voters: z.array(SimVoterSchema).max(SIM_MAX_VOTERS_PER_COUNTY),
  })
  .refine((f) => new Set(f.voters.map((v) => v.k)).size === f.voters.length, {
    path: ['voters'],
    message: 'duplicate voter number',
  });

const PercentSchema = z.number().min(0).max(100);
export const SimElectionFileSchema = z.strictObject({
  format: z.literal(SIM_ELECTION_FORMAT),
  electionId: ElectionIdSchema,
  createdAt: IsoTimestampSchema,
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
  contests: z
    .array(
      z.strictObject({
        contestId: ContestIdSchema,
        national: z.record(OptionIdSchema, PercentSchema),
        counties: z.record(TierIdSchema, z.record(OptionIdSchema, PercentSchema)),
      }),
    )
    .max(256),
});

/**
 * sim-data/grants.json (hosting spec 4.4): how many registrar and admin accounts visitors were
 * given through become-registrar / become-admin. Counts only: never a code or a principal id.
 */
export const SimGrantsFileSchema = z.strictObject({
  format: z.literal(SIM_GRANTS_FILE_FORMAT),
  registrar: z.record(TierIdSchema, z.int().min(0).max(1_000_000)),
  admin: z.int().min(0).max(1_000_000),
});

/**
 * sim-data/issued-codes.json (review F7): which enrollment codes the automatic simulated registrar
 * (approve.ts; site restructure B3) issued for people's own applications, by application id and
 * expiry only. The codes themselves stay in memory and are lost on a restart; this record lets a
 * code request after it replace exactly those (the county still reports them active), and never a
 * code a human registrar issued.
 */
export const SimIssuedCodesFileSchema = z.strictObject({
  format: z.literal(SIM_ISSUED_CODES_FORMAT),
  codes: z
    .array(
      z.strictObject({
        countyId: TierIdSchema,
        applicationId: UuidSchema,
        expiresAt: IsoTimestampSchema,
      }),
    )
    .max(SIM_ISSUED_CODES_MAX),
});

/**
 * sim-data/votes/<electionId>/<countyId>.json (Phase 4b spec 6.2): Simulate voting's state for one
 * election and county. `turnoutPct` is drawn once, on the first run, and kept; `voters` are the
 * selected simulated voters (by k) and how far each got. `votingKey` is the voter's separate
 * voting passkey WITH its secret key: SECRET, never printed or logged. `seq`/`tc` are the voter's
 * confirmed ballot. `tally` is the ground truth of what the simulator cast (counts only, for
 * Phase 5): the choices themselves are never stored. The file links a simulated voter (k) to an
 * alias-bound voting key and a tracking code, which is why it stays in the private sim-data folder
 * (THREAT_MODEL R-11).
 */
export const SimVoteStateSchema = z.enum(['selected', 'key_created', 'voted', 'failed']);
export const SimVoteEntrySchema = z
  .strictObject({
    k: z
      .int()
      .min(0)
      .max(SIM_MAX_VOTERS_PER_COUNTY - 1),
    state: SimVoteStateSchema,
    votingKey: PersistedCredentialSchema.nullable(), // SECRET
    seq: SeqSchema.nullable(),
    tc: B64u32Schema.nullable(),
    failure: z
      .string()
      .regex(/^[a-z0-9_]{1,64}$/)
      .nullable(),
    updatedAt: IsoTimestampSchema,
  })
  .refine((v) => (v.seq === null) === (v.tc === null), {
    path: ['tc'],
    message: 'seq and tc are stored together',
  })
  .refine((v) => v.state !== 'voted' || v.seq !== null, {
    path: ['seq'],
    message: 'a voted voter has its seq and tc',
  })
  .refine((v) => v.state !== 'key_created' || v.votingKey !== null, {
    path: ['votingKey'],
    message: 'key_created needs the voting key',
  })
  .refine((v) => (v.state === 'failed') === (v.failure !== null), {
    path: ['failure'],
    message: 'a failure code is stored exactly for a failed voter',
  });

export const SimVotesFileSchema = z
  .strictObject({
    format: z.literal(SIM_VOTES_FORMAT),
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    turnoutPct: z.number().min(SIM_VOTE.turnoutMinPct).max(SIM_VOTE.turnoutMaxPct),
    voters: z.array(SimVoteEntrySchema).max(SIM_MAX_VOTERS_PER_COUNTY),
    tally: z.record(ContestIdSchema, z.record(OptionIdSchema, CountSchema)),
    // Ballots found already cast at all three tiers whose choice this simulator no longer knows
    // (an earlier run was interrupted or crashed after the cast, before it saved the choice).
    // Ground truth: per contest, sum(tally) + untallied = the voters marked 'voted'.
    untallied: CountSchema.default(0),
  })
  .refine((f) => new Set(f.voters.map((v) => v.k)).size === f.voters.length, {
    path: ['voters'],
    message: 'duplicate voter number',
  });

export type PersistedCredentialFile = z.infer<typeof PersistedCredentialSchema>;
export type SimVoteState = z.infer<typeof SimVoteStateSchema>;
export type SimVoteEntry = z.infer<typeof SimVoteEntrySchema>;
export type SimVotesFile = z.infer<typeof SimVotesFileSchema>;
export type SimActorFile = z.infer<typeof SimActorSchema>;
export type SimStateFile = z.infer<typeof SimStateFileSchema>;
export type SimVoterStatus = z.infer<typeof SimVoterStatusSchema>;
export type SimVoter = z.infer<typeof SimVoterSchema>;
export type SimVotersFile = z.infer<typeof SimVotersFileSchema>;
export type SimElectionFile = z.infer<typeof SimElectionFileSchema>;
export type SimGrantsFile = z.infer<typeof SimGrantsFileSchema>;
export type SimIssuedCodesFile = z.infer<typeof SimIssuedCodesFileSchema>;

/** A sim-data problem: 'sim_data_invalid' (unreadable or invalid file) or 'sim_data_mismatch'. */
export class SimDataError extends Error {
  readonly code: 'sim_data_invalid' | 'sim_data_mismatch';

  constructor(code: 'sim_data_invalid' | 'sim_data_mismatch', message: string) {
    super(message);
    this.code = code;
    this.name = 'SimDataError';
  }
}

function errnoText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : 'I/O error';
}

function invalidFields(issues: readonly { path: readonly PropertyKey[] }[]): string {
  const fields = issues.map((i) =>
    i.path.length > 0
      ? i.path.map((p) => (typeof p === 'number' ? `[${p}]` : String(p))).join('.')
      : '(root)',
  );
  return [...new Set(fields)].slice(0, 8).join(', ');
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Writes `value` as JSON atomically: a new temp file (flag wx, mode 0600) in the same folder,
 * then rename over `path`. Windows may briefly lock the target (a sync client, an indexer), so the
 * rename is retried a few times.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: SIM_FILE_MODE,
  });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (attempt >= 4 || !RETRYABLE_RENAME.has(code)) throw error;
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw new Error(`cannot write sim-data file ${path} (${errnoText(error)})`);
  }
  if (process.platform !== 'win32') await chmod(path, SIM_FILE_MODE);
}

/** Reads and validates one file; null when it does not exist. Never echoes its contents. */
export async function readJsonFile<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SimDataError(
      'sim_data_invalid',
      `cannot read sim-data file ${path} (${errnoText(error)})`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    // The parser's message quotes the input: never pass it on.
    throw new SimDataError('sim_data_invalid', `sim-data file ${path} is not valid JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new SimDataError(
      'sim_data_invalid',
      `sim-data file ${path} is invalid (fields: ${invalidFields(result.error.issues)})`,
    );
  }
  return result.data;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: SIM_DIR_MODE });
  if (process.platform !== 'win32') await chmod(dir, SIM_DIR_MODE);
}

/** The sim-data folder: one writer per file at a time (writes to one path are serialised). */
export class SimStore {
  readonly dir: string;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(dir: string) {
    this.dir = dir;
  }

  get statePath(): string {
    return join(this.dir, 'state.json');
  }
  votersPath(countyId: string): string {
    return join(this.dir, 'voters', `${TierIdSchema.parse(countyId)}.json`);
  }
  electionPath(electionId: string): string {
    return join(this.dir, 'elections', `${ElectionIdSchema.parse(electionId)}.json`);
  }
  get grantsPath(): string {
    return join(this.dir, 'grants.json');
  }
  get issuedCodesPath(): string {
    return join(this.dir, 'issued-codes.json');
  }
  /** sim-data/votes/<electionId>/ (0700): Simulate voting's files of one election. */
  votesDir(electionId: string): string {
    return join(this.dir, 'votes', ElectionIdSchema.parse(electionId));
  }
  votesPath(electionId: string, countyId: string): string {
    return join(this.votesDir(electionId), `${TierIdSchema.parse(countyId)}.json`);
  }

  /** Creates sim-data/, voters/ and elections/ (0700; an existing folder is tightened to 0700). */
  async ensureDirs(): Promise<void> {
    await ensurePrivateDir(this.dir);
    await ensurePrivateDir(join(this.dir, 'voters'));
    await ensurePrivateDir(join(this.dir, 'elections'));
  }

  #write(path: string, value: unknown, before?: () => Promise<void>): Promise<void> {
    const prev = this.#queues.get(path) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        await before?.();
        await writeJsonAtomic(path, value);
      });
    this.#queues.set(path, next);
    return next;
  }

  readState(): Promise<SimStateFile | null> {
    return readJsonFile(this.statePath, SimStateFileSchema);
  }
  writeState(state: SimStateFile): Promise<void> {
    return this.#write(this.statePath, SimStateFileSchema.parse(state));
  }

  /**
   * state.json for this demo database: created when missing; SimDataError('sim_data_mismatch')
   * when it belongs to another instance.
   */
  async openState(instanceId: string, now: Date): Promise<SimStateFile> {
    await this.ensureDirs();
    const existing = await this.readState();
    if (existing !== null) {
      if (existing.instanceId !== instanceId) throw mismatchError();
      return existing;
    }
    const fresh: SimStateFile = {
      format: SIM_STATE_FORMAT,
      instanceId,
      createdAt: now.toISOString(),
      admin: null,
      registrars: {},
    };
    await this.writeState(fresh);
    return fresh;
  }

  async readVoters(countyId: string): Promise<SimVotersFile | null> {
    const file = await readJsonFile(this.votersPath(countyId), SimVotersFileSchema);
    if (file !== null && file.countyId !== countyId) {
      throw new SimDataError(
        'sim_data_invalid',
        `sim-data file ${this.votersPath(countyId)} is invalid (fields: countyId)`,
      );
    }
    return file;
  }
  /** Writes a snapshot of the voters (sorted by k). */
  writeVoters(countyId: string, voters: readonly SimVoter[]): Promise<void> {
    const file: SimVotersFile = {
      format: SIM_VOTERS_FORMAT,
      countyId,
      voters: [...voters].sort((a, b) => a.k - b.k).map((v) => ({ ...v })),
    };
    return this.#write(this.votersPath(countyId), SimVotersFileSchema.parse(file));
  }

  readElection(electionId: string): Promise<SimElectionFile | null> {
    return readJsonFile(this.electionPath(electionId), SimElectionFileSchema);
  }
  writeElection(file: SimElectionFile): Promise<void> {
    return this.#write(this.electionPath(file.electionId), SimElectionFileSchema.parse(file));
  }

  /**
   * Removes one election's popularity file and its votes folder, voting keys included
   * (public-mode pruning, hosting spec 4.6; Phase 4b spec 6.2). Waits for queued writes there.
   */
  async deleteElection(electionId: string): Promise<void> {
    const path = this.electionPath(electionId);
    const prev = this.#queues.get(path) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => rm(path, { force: true }));
    this.#queues.set(path, next);
    await next;
    const votes = this.votesDir(electionId);
    const pending = [...this.#queues.entries()]
      .filter(([p]) => dirname(p) === votes)
      .map(([, q]) => q.catch(() => undefined));
    await Promise.all(pending);
    await rm(votes, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  /** One election and county's votes file; null when it does not exist. */
  async readVotes(electionId: string, countyId: string): Promise<SimVotesFile | null> {
    const path = this.votesPath(electionId, countyId);
    const file = await readJsonFile(path, SimVotesFileSchema);
    if (file !== null && (file.electionId !== electionId || file.countyId !== countyId)) {
      throw new SimDataError(
        'sim_data_invalid',
        `sim-data file ${path} is invalid (fields: electionId, countyId)`,
      );
    }
    return file;
  }

  /** Writes a snapshot of a votes file (voters sorted by k) in its private 0700 folder. */
  async writeVotes(file: SimVotesFile): Promise<void> {
    const snapshot = SimVotesFileSchema.parse({
      ...file,
      voters: [...file.voters].sort((a, b) => a.k - b.k),
    });
    const path = this.votesPath(snapshot.electionId, snapshot.countyId);
    const folder = this.votesDir(snapshot.electionId);
    // Queued at once (in call order); the folders are made inside the queued write.
    return this.#write(path, snapshot, async () => {
      await ensurePrivateDir(join(this.dir, 'votes'));
      await ensurePrivateDir(folder);
    });
  }

  readGrants(): Promise<SimGrantsFile | null> {
    return readJsonFile(this.grantsPath, SimGrantsFileSchema);
  }
  writeGrants(file: SimGrantsFile): Promise<void> {
    return this.#write(this.grantsPath, SimGrantsFileSchema.parse(file));
  }

  readIssuedCodes(): Promise<SimIssuedCodesFile | null> {
    return readJsonFile(this.issuedCodesPath, SimIssuedCodesFileSchema);
  }
  writeIssuedCodes(file: SimIssuedCodesFile): Promise<void> {
    return this.#write(this.issuedCodesPath, SimIssuedCodesFileSchema.parse(file));
  }

  /** Every election file, newest createdAt first. */
  async listElections(): Promise<SimElectionFile[]> {
    let names: string[];
    try {
      names = await readdir(join(this.dir, 'elections'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const out: SimElectionFile[] = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const id = name.slice(0, -'.json'.length);
      if (!ElectionIdSchema.safeParse(id).success) continue;
      const file = await this.readElection(id);
      if (file !== null) out.push(file);
    }
    return out.sort((a, b) =>
      a.createdAt === b.createdAt
        ? b.electionId.localeCompare(a.electionId)
        : b.createdAt.localeCompare(a.createdAt),
    );
  }

  /** Resolves once every queued write has settled. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.#queues.values()]);
  }
}

export function mismatchError(): SimDataError {
  return new SimDataError(
    'sim_data_mismatch',
    'sim-data/ belongs to another demo database; run `npm run demo -- --reset --yes`',
  );
}
