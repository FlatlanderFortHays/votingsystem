// demo-data/secrets.json and demo-data/demo.json (Phase 4a spec 4.12, 8.2). secrets.json (0600,
// in the 0700 demo-data/) holds the generated superuser and role passwords of the local demo
// PostgreSQL; it is written before initdb so a crash never leaves a cluster nobody can log in to.
// demo.json is written only after the bootstrap plan succeeded; its instanceId ties sim-data/ to
// this database. Neither is ever printed, and errors name the file and fields only.
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { generatePassword, listDatabaseSpecs } from '@vs/db/plan';
import { IsoTimestampSchema, type JurisdictionsConfig } from '@vs/shared';

export const DEMO_SECRETS_FORMAT = 'vs-demo-secrets/v1';
export const DEMO_INFO_FORMAT = 'vs-demo/v1';

const PasswordSchema = z.string().min(16).max(200);
export const DemoSecretsSchema = z.strictObject({
  format: z.literal(DEMO_SECRETS_FORMAT),
  superuserPassword: PasswordSchema,
  roles: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), PasswordSchema),
});
export const DemoInfoSchema = z.strictObject({
  format: z.literal(DEMO_INFO_FORMAT),
  instanceId: z.uuid(),
  bootstrappedAt: IsoTimestampSchema,
  pgPort: z.int().min(1).max(65_535),
});
export type DemoSecrets = z.infer<typeof DemoSecretsSchema>;
export type DemoInfo = z.infer<typeof DemoInfoSchema>;

/** Fresh passwords for the superuser and both roles of every demo database. */
export function generateDemoSecrets(cfg: JurisdictionsConfig): DemoSecrets {
  const roles: Record<string, string> = {};
  for (const spec of listDatabaseSpecs(cfg, 'demo')) {
    roles[spec.ownerRole] = generatePassword();
    roles[spec.appRole] = generatePassword();
  }
  return { format: DEMO_SECRETS_FORMAT, superuserPassword: generatePassword(), roles };
}

/** The roles the config needs that the stored secrets lack (another config made demo-data). */
export function missingRoles(cfg: JurisdictionsConfig, secrets: DemoSecrets): string[] {
  return listDatabaseSpecs(cfg, 'demo')
    .flatMap((s) => [s.ownerRole, s.appRole])
    .filter((role) => secrets.roles[role] === undefined);
}

export function passwordMap(secrets: DemoSecrets): Map<string, string> {
  return new Map(Object.entries(secrets.roles));
}

/** Every password in the secrets: what the redactor removes from any message. */
export function allPasswords(secrets: DemoSecrets): string[] {
  return [secrets.superuserPassword, ...Object.values(secrets.roles)];
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
}

/** Atomic write of a 0600 JSON file (temp file with flag wx in the same folder, then rename). */
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw new Error(
      `cannot write ${path} (${(error as NodeJS.ErrnoException).code ?? 'I/O error'})`,
    );
  }
  if (process.platform !== 'win32') await chmod(path, 0o600);
}

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(
      `cannot read ${path} (${(error as NodeJS.ErrnoException).code ?? 'I/O error'})`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path} is not valid JSON; run npm run demo -- --reset --yes`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    const fields = [
      ...new Set(
        result.error.issues.map((i) =>
          i.path.length > 0 ? i.path.map(String).join('.') : '(root)',
        ),
      ),
    ].slice(0, 6);
    throw new Error(
      `${path} is invalid (fields: ${fields.join(', ')}); run npm run demo -- --reset --yes`,
    );
  }
  return result.data;
}

export const readDemoSecrets = (path: string): Promise<DemoSecrets | null> =>
  readJson(path, DemoSecretsSchema);
export const readDemoInfo = (path: string): Promise<DemoInfo | null> =>
  readJson(path, DemoInfoSchema);
