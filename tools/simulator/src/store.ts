// sim-data/ (DESIGN 9, 20; Phase 4a spec 4.12): the simulator's private state. It holds the
// simulator's own passkeys (admin, registrars), every simulated voter's status token and passkey,
// each randomized election's popularity, and grants.json: how many registrar and admin accounts
// visitors were given (counts only; hosting spec 4.4), and votes/<electionId>/<countyId>.json:
// Simulate voting's turnout, selection, each voter's separate voting passkey (a secret) and
// ground-truth tally counts (Phase 4b spec 6.2). Phase 5a (spec 7.7): voters/<county>.json v2 keeps
// each simulated voter's registrations per year (one login passkey across years: a renewal keeps
// it), elections/<id>.json v2 adds the election's name, year and teams, and elections-index.json
// lists every election the simulator made (never pruned). v1 files are read and converted, and
// written back as v2 on the next write. Phase 5b (spec 8.7): cheats/<id>.json records each
// Simulate cheating done on an election (method, tier, county, N, team, time, client tag) and
// counts/<id>.json the Count job's summary with the simulator's own tally; nothing in them is
// secret, but they live here too. The enrollment passphrase: voters/<county>.json v2 may hold each
// voter's `passphraseSeed` (a secret, the simulation's stand-in for a passphrase-derived key). The folder is 0700 and every file 0600, written atomically
// (a temp file created with flag wx and mode 0600 in the same folder, then renamed); it is
// gitignored and never printed. Errors name the path and the invalid fields only, never a value,
// because the values are secrets.
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  B64u32Schema,
  CountSchema,
  LEGACY_REGISTRATION_YEAR,
  SimTeamSchema,
  templateContests,
  YearSchema,
  type BallotTemplateContest,
  ElectionIdSchema,
  IsoTimestampSchema,
  MAX_OPTION_REFS,
  OptionIdSchema,
  OptionRefSchema,
  ContestIdSchema,
  SeqSchema,
  SIM_CHEAT,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTE,
  SIM_VOTER_IDENTITY_OFFSET,
  SimCheatMethodSchema,
  SimCountSummarySchema,
  StatusTokenSchema,
  TierIdSchema,
  UuidSchema,
  ApplicationReasonSchema,
  b64uString,
} from '@vs/shared';
import { PERSISTED_PASSKEY_FORMAT } from '@vs/virtual-authenticator';

export const SIM_STATE_FORMAT = 'vs-sim-state/v1';
export const SIM_VOTERS_FORMAT = 'vs-sim-voters/v2';
export const SIM_VOTERS_V1_FORMAT = 'vs-sim-voters/v1';
export const SIM_ELECTION_FORMAT = 'vs-sim-election/v2';
export const SIM_ELECTION_V1_FORMAT = 'vs-sim-election/v1';
export const SIM_ELECTIONS_INDEX_FORMAT = 'vs-sim-elections-index/v1';
/** At most this many registrations per simulated voter (the newest years kept). */
export const SIM_MAX_REGISTRATIONS = 20;
/** At most this many entries in elections-index.json (newest first). */
export const SIM_INDEX_MAX = 100;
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

/** v1 (before Phase 5a): one application per voter; 'enrolled' = registered with a passkey. */
export const SimVoterStatusV1Schema = z.enum([
  'submitted',
  'pending_federal',
  'registered',
  'enrolled',
  'rejected',
  'pending_review',
  'failed',
]);

export const SimVoterV1Schema = z
  .strictObject({
    k: z
      .int()
      .min(0)
      .max(SIM_MAX_VOTERS_PER_COUNTY - 1),
    identityIndex: z.int(), // SIM_VOTER_IDENTITY_OFFSET + k: the identity is derived, not stored
    applicationId: UuidSchema,
    statusToken: StatusTokenSchema,
    status: SimVoterStatusV1Schema,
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

export const SimVotersFileV1Schema = z
  .strictObject({
    format: z.literal(SIM_VOTERS_V1_FORMAT),
    countyId: TierIdSchema,
    voters: z.array(SimVoterV1Schema).max(SIM_MAX_VOTERS_PER_COUNTY),
  })
  .refine((f) => new Set(f.voters.map((v) => v.k)).size === f.voters.length, {
    path: ['voters'],
    message: 'duplicate voter number',
  });

/** One registration year of a simulated voter, as the county last reported it ('approved' is
 *  recorded as 'pending_federal'; 'failed': a final refusal of the simulator's own request). */
export const SimRegistrationStatusSchema = z.enum([
  'submitted',
  'pending_federal',
  'registered',
  'rejected',
  'pending_review',
  'failed',
]);

export const SimRegistrationSchema = z.strictObject({
  year: YearSchema,
  applicationId: UuidSchema,
  statusToken: StatusTokenSchema, // SECRET
  status: SimRegistrationStatusSchema,
  reason: ApplicationReasonSchema.nullable(),
  updatedAt: IsoTimestampSchema,
});

/**
 * v2 (Phase 5a): a simulated voter is one person with one county account across years. Its login
 * passkey (`credential`, SECRET) is kept from year to year: a renewal links the new year's
 * registration to the same account at the county. `registrations` holds one entry per year,
 * ascending, at most SIM_MAX_REGISTRATIONS (the oldest dropped).
 */
export const SimVoterSchema = z
  .strictObject({
    k: z
      .int()
      .min(0)
      .max(SIM_MAX_VOTERS_PER_COUNTY - 1),
    identityIndex: z.int(), // SIM_VOTER_IDENTITY_OFFSET + k: the identity is derived, not stored
    credential: PersistedCredentialSchema.nullable(),
    // SECRET. The enrollment passphrase stand-in (simulation shortcut, DESIGN 20): a random 32-byte
    // Ed25519 seed whose public key the voter registers with every application in place of a key
    // derived from a passphrase, and with which it signs the county's enrollment challenge. Absent
    // for a voter saved before the passphrase (it gets one at its next application); an older v2
    // file loads unchanged.
    passphraseSeed: B64u32Schema.optional(),
    registrations: z.array(SimRegistrationSchema).min(1).max(SIM_MAX_REGISTRATIONS),
  })
  .refine((v) => v.identityIndex === SIM_VOTER_IDENTITY_OFFSET + v.k, {
    path: ['identityIndex'],
    message: 'identityIndex must be SIM_VOTER_IDENTITY_OFFSET + k',
  })
  .refine((v) => v.registrations.every((r, i, all) => i === 0 || all[i - 1]!.year < r.year), {
    path: ['registrations'],
    message: 'one registration per year, ascending',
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
const SimContestPopularitySchema = z.strictObject({
  contestId: ContestIdSchema,
  national: z.record(OptionIdSchema, PercentSchema),
  counties: z.record(TierIdSchema, z.record(OptionIdSchema, PercentSchema)),
});
export const SimElectionFileV1Schema = z.strictObject({
  format: z.literal(SIM_ELECTION_V1_FORMAT),
  electionId: ElectionIdSchema,
  createdAt: IsoTimestampSchema,
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
  contests: z.array(SimContestPopularitySchema).max(256),
});
/**
 * elections/<id>.json v2 (Phase 5a): the popularity (SECRET from the tiers: no tier ever sees it)
 * plus the election's name, year and teams (the headline contest, ballot order) as the simulator
 * asked for them.
 */
export const SimElectionFileSchema = z.strictObject({
  format: z.literal(SIM_ELECTION_FORMAT),
  electionId: ElectionIdSchema,
  createdAt: IsoTimestampSchema,
  title: z.string().min(1).max(120),
  year: YearSchema,
  teams: z.array(SimTeamSchema).min(1).max(32),
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
  contests: z.array(SimContestPopularitySchema).max(256),
});

/** One entry of elections-index.json: what the status shows about an election (no popularity). */
export const SimIndexEntrySchema = z.strictObject({
  electionId: ElectionIdSchema,
  createdAt: IsoTimestampSchema,
  title: z.string().min(1).max(120),
  year: YearSchema,
  teams: z.array(SimTeamSchema).min(1).max(32),
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS), // for the frozen v4 status
});
export const SimElectionsIndexFileSchema = z
  .strictObject({
    format: z.literal(SIM_ELECTIONS_INDEX_FORMAT),
    elections: z.array(SimIndexEntrySchema).max(SIM_INDEX_MAX),
  })
  .refine((f) => new Set(f.elections.map((e) => e.electionId)).size === f.elections.length, {
    path: ['elections'],
    message: 'duplicate election id',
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
    // (an earlier run was interrupted or crashed after the cast, before it saved the choice), plus
    // ballots two of the three tiers confirmed (failed 'partial_cast' voters: the count counts them).
    // Ground truth: per contest, sum(tally) + untallied = the voters marked 'voted' + partial_cast.
    untallied: CountSchema.default(0),
  })
  .refine((f) => new Set(f.voters.map((v) => v.k)).size === f.voters.length, {
    path: ['voters'],
    message: 'duplicate voter number',
  });

/**
 * sim-data/cheats/<electionId>.json (Phase 5b spec 8.7): every Simulate cheating done on one
 * election, oldest first, at most SIM_CHEAT.perElection. The client tag (an 8-hex HMAC of the
 * visitor's address bucket, or 'local') stays in this file: never in the status or a job view.
 */
export const SIM_CHEATS_FORMAT = 'vs-sim-cheats/v1';
export const SimCheatEntrySchema = z.strictObject({
  id: UuidSchema,
  method: SimCheatMethodSchema,
  tierId: TierIdSchema,
  countyId: TierIdSchema,
  optionId: OptionIdSchema.nullable(),
  requested: z.int().min(1).max(SIM_CHEAT.maxBallots),
  affected: CountSchema,
  at: IsoTimestampSchema,
  clientTag: z.string().regex(/^([0-9a-f]{8}|local)$/), // file only, never in the status or a view
});
export const SimCheatsFileSchema = z.strictObject({
  format: z.literal(SIM_CHEATS_FORMAT),
  electionId: ElectionIdSchema,
  cheats: z.array(SimCheatEntrySchema).max(SIM_CHEAT.perElection),
});

/** sim-data/counts/<electionId>.json (Phase 5b spec 8.7): the Count job's summary. */
export const SIM_COUNT_FORMAT = 'vs-sim-count/v1';
export const SimCountFileSchema = z.strictObject({
  format: z.literal(SIM_COUNT_FORMAT),
  electionId: ElectionIdSchema,
  summary: SimCountSummarySchema,
});

export type SimCheatEntry = z.infer<typeof SimCheatEntrySchema>;
export type SimCheatsFile = z.infer<typeof SimCheatsFileSchema>;
export type SimCountFile = z.infer<typeof SimCountFileSchema>;
export type PersistedCredentialFile = z.infer<typeof PersistedCredentialSchema>;
export type SimVoteState = z.infer<typeof SimVoteStateSchema>;
export type SimVoteEntry = z.infer<typeof SimVoteEntrySchema>;
export type SimVotesFile = z.infer<typeof SimVotesFileSchema>;
export type SimActorFile = z.infer<typeof SimActorSchema>;
export type SimStateFile = z.infer<typeof SimStateFileSchema>;
export type SimVoterStatusV1 = z.infer<typeof SimVoterStatusV1Schema>;
export type SimVoterV1 = z.infer<typeof SimVoterV1Schema>;
export type SimVotersFileV1 = z.infer<typeof SimVotersFileV1Schema>;
export type SimRegistrationStatus = z.infer<typeof SimRegistrationStatusSchema>;
export type SimRegistration = z.infer<typeof SimRegistrationSchema>;
export type SimVoter = z.infer<typeof SimVoterSchema>;
export type SimVotersFile = z.infer<typeof SimVotersFileSchema>;
export type SimElectionFileV1 = z.infer<typeof SimElectionFileV1Schema>;
export type SimElectionFile = z.infer<typeof SimElectionFileSchema>;
export type SimIndexEntry = z.infer<typeof SimIndexEntrySchema>;
export type SimElectionsIndexFile = z.infer<typeof SimElectionsIndexFileSchema>;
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

/** Reads one file as JSON; null when it does not exist. Never echoes its contents. */
async function readJsonRaw(path: string): Promise<{ json: unknown } | null> {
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
  try {
    return { json: JSON.parse(text) as unknown };
  } catch {
    // The parser's message quotes the input: never pass it on.
    throw new SimDataError('sim_data_invalid', `sim-data file ${path} is not valid JSON`);
  }
}

/** Validates a file's JSON; the error names the path and the invalid fields only. */
function validate<T>(path: string, schema: z.ZodType<T>, json: unknown): T {
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new SimDataError(
      'sim_data_invalid',
      `sim-data file ${path} is invalid (fields: ${invalidFields(result.error.issues)})`,
    );
  }
  return result.data;
}

/** Reads and validates one file; null when it does not exist. Never echoes its contents. */
export async function readJsonFile<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await readJsonRaw(path);
  return raw === null ? null : validate(path, schema, raw.json);
}

/** The `format` field of a file's JSON, or null. */
function formatOf(json: unknown): unknown {
  return typeof json === 'object' && json !== null && 'format' in json
    ? (json as { format: unknown }).format
    : null;
}

/** A v1 voter as v2: one registration for 2026 ('enrolled' -> 'registered'), the passkey kept. */
export function voterFromV1(v: SimVoterV1): SimVoter {
  return {
    k: v.k,
    identityIndex: v.identityIndex,
    credential: v.credential,
    registrations: [
      {
        year: LEGACY_REGISTRATION_YEAR,
        applicationId: v.applicationId,
        statusToken: v.statusToken,
        status: v.status === 'enrolled' ? 'registered' : v.status,
        reason: v.reason,
        updatedAt: v.updatedAt,
      },
    ],
  };
}

/** The ballot template a v1 election file is read against (its name and team names). */
export interface LegacyTemplate {
  title: string;
  contests: readonly BallotTemplateContest[];
}

/**
 * A v1 election file as v2: the template's name, year 2026, and the headline (first) contest's
 * template labels for the options on its ballot. Without a template (some tests): the name
 * 'Simulated election' and the first popularity contest's option ids as labels.
 */
export function electionFromV1(
  f: SimElectionFileV1,
  template: LegacyTemplate | null,
): SimElectionFile {
  let title = 'Simulated election';
  let teams: { optionId: string; label: string }[] = [];
  if (template !== null) {
    title = template.title;
    try {
      const headline = templateContests(template.contests, f.includeOptional)[0];
      teams = (headline?.options ?? []).map((o) => ({ optionId: o.optionId, label: o.label }));
    } catch {
      teams = [];
    }
  }
  if (teams.length === 0) {
    teams = Object.keys(f.contests[0]?.national ?? {}).map((id) => ({ optionId: id, label: id }));
  }
  if (teams.length === 0) teams = [{ optionId: 'unknown', label: 'unknown' }];
  return {
    format: SIM_ELECTION_FORMAT,
    electionId: f.electionId,
    createdAt: f.createdAt,
    title,
    year: LEGACY_REGISTRATION_YEAR,
    teams,
    includeOptional: f.includeOptional,
    contests: f.contests,
  };
}

/** An election file's index entry. */
export function indexEntryOf(f: SimElectionFile): SimIndexEntry {
  return {
    electionId: f.electionId,
    createdAt: f.createdAt,
    title: f.title,
    year: f.year,
    teams: structuredClone(f.teams),
    includeOptional: structuredClone(f.includeOptional),
  };
}

/** Newest createdAt first, then electionId descending (the listing order everywhere). */
export function newestFirst<T extends { createdAt: string; electionId: string }>(
  a: T,
  b: T,
): number {
  return a.createdAt === b.createdAt
    ? b.electionId.localeCompare(a.electionId)
    : b.createdAt.localeCompare(a.createdAt);
}

/** The voter's registration for `year`, or null. */
export function registrationFor(voter: SimVoter, year: number): SimRegistration | null {
  return voter.registrations.find((r) => r.year === year) ?? null;
}

/** Adds or replaces the registration of `reg.year` (ascending; the oldest dropped beyond the cap). */
export function putRegistration(voter: SimVoter, reg: SimRegistration): void {
  const rest = voter.registrations.filter((r) => r.year !== reg.year);
  rest.push(reg);
  rest.sort((a, b) => a.year - b.year);
  voter.registrations = rest.slice(-SIM_MAX_REGISTRATIONS);
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: SIM_DIR_MODE });
  if (process.platform !== 'win32') await chmod(dir, SIM_DIR_MODE);
}

/** The sim-data folder: one writer per file at a time (writes to one path are serialised). */
export class SimStore {
  readonly dir: string;
  readonly #queues = new Map<string, Promise<void>>();
  readonly #template: LegacyTemplate | null;

  /** `template`: the config's ballot template, to read v1 election files (their name and teams). */
  constructor(dir: string, template: LegacyTemplate | null = null) {
    this.dir = dir;
    this.#template = template;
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
  get indexPath(): string {
    return join(this.dir, 'elections-index.json');
  }
  /** sim-data/votes/<electionId>/ (0700): Simulate voting's files of one election. */
  votesDir(electionId: string): string {
    return join(this.dir, 'votes', ElectionIdSchema.parse(electionId));
  }
  votesPath(electionId: string, countyId: string): string {
    return join(this.votesDir(electionId), `${TierIdSchema.parse(countyId)}.json`);
  }
  /** sim-data/cheats/<electionId>.json (Phase 5b). */
  cheatsPath(electionId: string): string {
    return join(this.dir, 'cheats', `${ElectionIdSchema.parse(electionId)}.json`);
  }
  /** sim-data/counts/<electionId>.json (Phase 5b). */
  countPath(electionId: string): string {
    return join(this.dir, 'counts', `${ElectionIdSchema.parse(electionId)}.json`);
  }

  /** Creates sim-data/, voters/ and elections/ (0700; an existing folder is tightened to 0700). */
  async ensureDirs(): Promise<void> {
    await ensurePrivateDir(this.dir);
    await ensurePrivateDir(join(this.dir, 'voters'));
    await ensurePrivateDir(join(this.dir, 'elections'));
  }

  #write(path: string, value: unknown, before?: () => Promise<void>): Promise<void> {
    return this.#queue(path, async () => {
      await before?.();
      await writeJsonAtomic(path, value);
    });
  }

  /** Runs `fn` after every queued operation on `path` (one writer per file at a time). */
  #queue<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(path) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.#queues.set(
      path,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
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

  /** One county's voters (a v1 file is converted to v2; written as v2 on the next write). */
  async readVoters(countyId: string): Promise<SimVotersFile | null> {
    const path = this.votersPath(countyId);
    const raw = await readJsonRaw(path);
    if (raw === null) return null;
    let file: SimVotersFile;
    if (formatOf(raw.json) === SIM_VOTERS_V1_FORMAT) {
      const v1 = validate(path, SimVotersFileV1Schema, raw.json);
      file = {
        format: SIM_VOTERS_FORMAT,
        countyId: v1.countyId,
        voters: v1.voters.map(voterFromV1),
      };
    } else {
      file = validate(path, SimVotersFileSchema, raw.json);
    }
    if (file.countyId !== countyId) {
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
      voters: [...voters].sort((a, b) => a.k - b.k).map((v) => structuredClone(v)),
    };
    return this.#write(this.votersPath(countyId), SimVotersFileSchema.parse(file));
  }

  /** One election file (a v1 file is converted: the template's name, 2026, template labels). */
  async readElection(electionId: string): Promise<SimElectionFile | null> {
    const path = this.electionPath(electionId);
    const raw = await readJsonRaw(path);
    if (raw === null) return null;
    if (formatOf(raw.json) === SIM_ELECTION_V1_FORMAT) {
      return electionFromV1(validate(path, SimElectionFileV1Schema, raw.json), this.#template);
    }
    return validate(path, SimElectionFileSchema, raw.json);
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
    // Phase 5b: its cheats and count files are KEPT (a few hundred bytes each): the databases still
    // hold what the cheats did, the per-election cap must not start over, and a certified
    // election's count summary stays on its page (review F5).
  }

  /** One election's cheats (oldest first); [] when there is no file. */
  async readCheats(electionId: string): Promise<SimCheatEntry[]> {
    const path = this.cheatsPath(electionId);
    const file = await readJsonFile(path, SimCheatsFileSchema);
    if (file === null) return [];
    if (file.electionId !== electionId) {
      throw new SimDataError(
        'sim_data_invalid',
        `sim-data file ${path} is invalid (fields: electionId)`,
      );
    }
    return file.cheats;
  }

  /**
   * Appends one cheat to the election's file (read, append, write, queued per file) and resolves
   * to the whole list. SimDataError('sim_data_invalid') beyond SIM_CHEAT.perElection.
   */
  appendCheat(electionId: string, entry: SimCheatEntry): Promise<SimCheatEntry[]> {
    const path = this.cheatsPath(electionId);
    return this.#queue(path, async () => {
      const cheats = [...(await this.readCheats(electionId)), SimCheatEntrySchema.parse(entry)];
      if (cheats.length > SIM_CHEAT.perElection) {
        throw new SimDataError(
          'sim_data_invalid',
          `sim-data file ${path} already holds ${SIM_CHEAT.perElection} cheats`,
        );
      }
      await ensurePrivateDir(join(this.dir, 'cheats'));
      await writeJsonAtomic(
        path,
        SimCheatsFileSchema.parse({ format: SIM_CHEATS_FORMAT, electionId, cheats }),
      );
      return cheats;
    });
  }

  /** One election's count summary; null when there is no file. */
  async readCount(electionId: string): Promise<SimCountFile['summary'] | null> {
    const path = this.countPath(electionId);
    const file = await readJsonFile(path, SimCountFileSchema);
    if (file === null) return null;
    if (file.electionId !== electionId) {
      throw new SimDataError(
        'sim_data_invalid',
        `sim-data file ${path} is invalid (fields: electionId)`,
      );
    }
    return file.summary;
  }

  /** Writes (replaces) one election's count summary. */
  writeCount(electionId: string, summary: SimCountFile['summary']): Promise<void> {
    const file = SimCountFileSchema.parse({ format: SIM_COUNT_FORMAT, electionId, summary });
    return this.#write(this.countPath(electionId), file, () =>
      ensurePrivateDir(join(this.dir, 'counts')),
    );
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

  readIndex(): Promise<SimElectionsIndexFile | null> {
    return readJsonFile(this.indexPath, SimElectionsIndexFileSchema);
  }
  /** Writes the index: newest first, one entry per election id, at most SIM_INDEX_MAX. */
  writeIndex(entries: readonly SimIndexEntry[]): Promise<void> {
    const seen = new Set<string>();
    const elections = [...entries]
      .sort(newestFirst)
      .filter((e) => {
        if (seen.has(e.electionId)) return false;
        seen.add(e.electionId);
        return true;
      })
      .slice(0, SIM_INDEX_MAX)
      .map((e) => structuredClone(e));
    return this.#write(
      this.indexPath,
      SimElectionsIndexFileSchema.parse({ format: SIM_ELECTIONS_INDEX_FORMAT, elections }),
    );
  }
  /**
   * The index (newest first). Built from the election files when it is missing, and written then.
   * It is never pruned: public-mode pruning removes election files, votes folders and trustee
   * folders only.
   */
  async loadIndex(): Promise<SimIndexEntry[]> {
    const file = await this.readIndex();
    if (file !== null) return file.elections;
    const built = (await this.listElections()).map(indexEntryOf).slice(0, SIM_INDEX_MAX);
    if (built.length > 0) {
      await ensurePrivateDir(this.dir);
      await this.writeIndex(built);
    }
    return built;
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
    return out.sort(newestFirst);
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
