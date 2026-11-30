import { z } from 'zod';
import {
  B64u32Schema,
  ContestIdSchema,
  DATABASE_RE,
  ElectionIdSchema,
  OptionIdSchema,
  TierIdSchema,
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

export const StateConfigSchema = z.strictObject({
  ...TierEndpointSchema.shape,
  counties: z.array(TierEndpointSchema).min(1).max(64),
});

export const DemoOptionSchema = z.strictObject({
  optionId: OptionIdSchema,
  label: z.string().min(1).max(120),
});

export const DemoContestSchema = z.strictObject({
  contestId: ContestIdSchema,
  jurisdiction: TierIdSchema,
  title: z.string().min(1).max(120),
  selections: z.literal(1),
  options: z.array(DemoOptionSchema).min(2).max(32),
});

// Postgres truncates identifiers longer than 63 bytes; `<database>_owner` is the longest role name.
const MAX_IDENTIFIER = 63;

export const JurisdictionsConfigSchema = z
  .strictObject({
    version: z.literal(1),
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
    demoElection: z.strictObject({
      electionId: ElectionIdSchema,
      title: z.string().min(1).max(120),
      contests: z.array(DemoContestSchema).min(1).max(256),
    }),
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

    // 6. Demo contests: known jurisdiction, unique ids, exactly one 'skip' option.
    const contestIds = new Set<string>();
    cfg.demoElection.contests.forEach((contest, i) => {
      const path = ['demoElection', 'contests', i];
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
      const skips = contest.options.filter((o) => o.optionId === 'skip').length;
      if (skips !== 1) issue([...path, 'options'], 'contest must have exactly one "skip" option');
    });

    // 7. Each county's ballot style has one contest per level (federal, its state, itself).
    const contestsFor = (tierId: string): number =>
      cfg.demoElection.contests.filter((c) => c.jurisdiction === tierId).length;
    cfg.states.forEach((state, si) => {
      state.counties.forEach((county, ci) => {
        const path = ['states', si, 'counties', ci];
        for (const [level, tierId] of [
          ['federal', cfg.federal.id],
          ['state', state.id],
          ['county', county.id],
        ] as const) {
          const n = contestsFor(tierId);
          if (n !== 1) {
            issue(path, `county "${county.id}" needs exactly one ${level} contest, found ${n}`);
          }
        }
      });
    });
  });

export type JurisdictionsConfig = z.infer<typeof JurisdictionsConfigSchema>;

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
