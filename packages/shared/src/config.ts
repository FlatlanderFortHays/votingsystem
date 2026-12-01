import { z } from 'zod';
import {
  B64u32Schema,
  ContestIdSchema,
  DATABASE_RE,
  FipsSchema,
  OptionIdSchema,
  TierIdSchema,
  TrusteeIdSchema,
} from './primitives.js';

export class ConfigError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const TierEndpointSchema = z.strictObject({
  id: TierIdSchema,
  name: z.string().min(1).max(80),
  database: z.string().regex(DATABASE_RE),
  devPort: z.int().min(1024).max(65535),
  publicUrl: z.url({ protocol: /^https$/ }).nullable(),
  publicKey: B64u32Schema.nullable(),
});

// A county tier (DESIGN 3). fips and population are optional: the six-tier test fixture has neither.
export const CountyConfigSchema = z.strictObject({
  ...TierEndpointSchema.shape,
  fips: FipsSchema.optional(), // the map (DESIGN 15); every default-config county has one
  population: z.int().min(1).max(50_000_000).optional(), // simulated-voter scaling only (DESIGN 20)
});

export const StateConfigSchema = z.strictObject({
  ...TierEndpointSchema.shape,
  counties: z.array(CountyConfigSchema).min(1).max(64),
});

export const MAX_TRUSTEES = 16;
export const MAX_CONTESTS_PER_STYLE = 16;

// The election's trustees (DESIGN 8.2): their own list, independent of the tiers. The id becomes a
// file name (trustees/<electionId>/<trusteeId>.share.json). Manifest trustee order = this order.
export const TrusteeConfigSchema = z.strictObject({
  id: TrusteeIdSchema,
  name: z.string().min(1).max(80),
});

// The ballot template (DESIGN 7 step 1): every election's contests come from it. An option marked
// optional is on the ballot only when the create request includes it (e.g. Team C).
export const BallotTemplateOptionSchema = z.strictObject({
  optionId: OptionIdSchema,
  label: z.string().min(1).max(120),
  optional: z.boolean().optional(), // true: on the ballot only when the create request includes it
});

export const BallotTemplateContestSchema = z.strictObject({
  contestId: ContestIdSchema,
  jurisdiction: TierIdSchema,
  title: z.string().min(1).max(120),
  selections: z.literal(1),
  options: z.array(BallotTemplateOptionSchema).min(2).max(32),
});

export const BallotTemplateSchema = z.strictObject({
  title: z.string().min(1).max(120),
  contests: z.array(BallotTemplateContestSchema).min(1).max(256),
});

// Postgres truncates identifiers longer than 63 bytes; `<database>_owner` is the longest role name.
const MAX_IDENTIFIER = 63;

export const JurisdictionsConfigSchema = z
  .strictObject({
    version: z.literal(2),
    web: z.strictObject({
      dev: z.strictObject({ origin: z.url(), rpId: z.string().min(1) }),
      production: z.strictObject({
        origin: z.url({ protocol: /^https$/ }),
        rpId: z.string().min(1),
      }),
    }),
    federal: TierEndpointSchema,
    states: z.array(StateConfigSchema).min(1).max(64),
    testDatabases: z.strictObject({
      county: z.string().regex(DATABASE_RE),
      state: z.string().regex(DATABASE_RE),
      federal: z.string().regex(DATABASE_RE),
    }),
    trustees: z.array(TrusteeConfigSchema).min(1).max(MAX_TRUSTEES),
    ballotTemplate: BallotTemplateSchema,
  })
  .superRefine((cfg, ctx) => {
    const issue = (path: PropertyKey[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };

    // 1. The federal tier id is fixed (other code addresses it by name).
    if (cfg.federal.id !== 'federal') issue(['federal', 'id'], 'federal.id must be "federal"');

    // Every tier endpoint with its path, in listTiers order.
    const endpoints: { path: PropertyKey[]; id: string; database: string; devPort: number }[] = [
      { path: ['federal'], ...cfg.federal },
    ];
    cfg.states.forEach((state, si) => {
      endpoints.push({ path: ['states', si], ...state });
      state.counties.forEach((county, ci) => {
        endpoints.push({ path: ['states', si, 'counties', ci], ...county });
      });
    });

    // 2. Tier ids unique across the file.
    const ids = new Set<string>();
    for (const e of endpoints) {
      if (ids.has(e.id)) issue([...e.path, 'id'], `duplicate tier id "${e.id}"`);
      ids.add(e.id);
    }

    // 3. Database names unique, distinct from test databases; test names distinct.
    const databases = new Set<string>();
    const testNames = cfg.testDatabases;
    for (const kind of ['county', 'state', 'federal'] as const) {
      const name = testNames[kind];
      if (databases.has(name)) issue(['testDatabases', kind], `duplicate test database "${name}"`);
      databases.add(name);
    }
    for (const e of endpoints) {
      if (databases.has(e.database)) {
        issue([...e.path, 'database'], `duplicate database "${e.database}"`);
      }
      databases.add(e.database);
    }

    // 4. Dev ports unique.
    const ports = new Set<number>();
    for (const e of endpoints) {
      if (ports.has(e.devPort)) issue([...e.path, 'devPort'], `duplicate devPort ${e.devPort}`);
      ports.add(e.devPort);
    }

    // 5. Derived role names fit in a Postgres identifier.
    for (const name of databases) {
      if (`${name}_owner`.length > MAX_IDENTIFIER) {
        issue([], `database "${name}" is too long for its derived role names`);
      }
    }

    // 6. Trustee ids unique.
    const trusteeIds = new Set<string>();
    cfg.trustees.forEach((t, i) => {
      if (trusteeIds.has(t.id)) issue(['trustees', i, 'id'], `duplicate trustee id "${t.id}"`);
      trusteeIds.add(t.id);
    });

    // 7. Ballot template: known jurisdiction, unique contest ids, unique option ids within a
    //    contest, at least two options that are always on the ballot.
    const contestIds = new Set<string>();
    cfg.ballotTemplate.contests.forEach((contest, i) => {
      const path = ['ballotTemplate', 'contests', i];
      if (!ids.has(contest.jurisdiction)) {
        issue([...path, 'jurisdiction'], `unknown jurisdiction "${contest.jurisdiction}"`);
      }
      if (contestIds.has(contest.contestId)) {
        issue([...path, 'contestId'], `duplicate contest id "${contest.contestId}"`);
      }
      contestIds.add(contest.contestId);
      const optionIds = new Set<string>();
      contest.options.forEach((option, oi) => {
        if (optionIds.has(option.optionId)) {
          issue([...path, 'options', oi, 'optionId'], `duplicate option id "${option.optionId}"`);
        }
        optionIds.add(option.optionId);
      });
      if (contest.options.filter((o) => o.optional !== true).length < 2) {
        issue(
          [...path, 'options'],
          `contest "${contest.contestId}" needs at least two options that are not optional`,
        );
      }
    });

    // 8. Each county's ballot (contests of federal, its state and itself) has 1 to
    //    MAX_CONTESTS_PER_STYLE contests.
    cfg.states.forEach((state, si) => {
      state.counties.forEach((county, ci) => {
        const levels = new Set([cfg.federal.id, state.id, county.id]);
        const n = cfg.ballotTemplate.contests.filter((c) => levels.has(c.jurisdiction)).length;
        if (n < 1 || n > MAX_CONTESTS_PER_STYLE) {
          issue(
            ['states', si, 'counties', ci],
            `county "${county.id}" has ${n} contests on its ballot (1 to ${MAX_CONTESTS_PER_STYLE} allowed)`,
          );
        }
      });
    });

    // 9. County FIPS codes unique where present.
    const fipsCodes = new Set<string>();
    cfg.states.forEach((state, si) => {
      state.counties.forEach((county, ci) => {
        if (county.fips === undefined) return;
        if (fipsCodes.has(county.fips)) {
          issue(['states', si, 'counties', ci, 'fips'], `duplicate fips "${county.fips}"`);
        }
        fipsCodes.add(county.fips);
      });
    });
  });

export type JurisdictionsConfig = z.infer<typeof JurisdictionsConfigSchema>;
export type CountyConfig = z.infer<typeof CountyConfigSchema>;
export type StateConfig = z.infer<typeof StateConfigSchema>;
export type TrusteeConfig = z.infer<typeof TrusteeConfigSchema>;
export type BallotTemplateOption = z.infer<typeof BallotTemplateOptionSchema>;
export type BallotTemplateContest = z.infer<typeof BallotTemplateContestSchema>;
export type BallotTemplate = z.infer<typeof BallotTemplateSchema>;

export function parseJurisdictionsConfig(json: unknown): JurisdictionsConfig {
  const result = JurisdictionsConfigSchema.safeParse(json);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
      .join('; ');
    throw new ConfigError(`Invalid jurisdictions config: ${details}`);
  }
  return result.data;
}
