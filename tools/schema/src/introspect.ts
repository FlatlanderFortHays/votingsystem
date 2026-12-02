// Reads the final schema of one tier database back from the PostgreSQL catalog (DESIGN 13), so the
// committed schema files show exactly what the migrations build, not what someone remembers them
// to build. Read-only: only catalog queries, plus a session-level search_path so the definitions
// PostgreSQL prints don't depend on the caller's settings.
import type pg from 'pg';

export type TierKind = 'county' | 'state' | 'federal';
export const TIER_KINDS: readonly TierKind[] = ['county', 'state', 'federal'];

export interface ColumnInfo {
  name: string;
  type: string;
  notNull: boolean;
  default: string | null;
  identity: 'ALWAYS' | 'BY DEFAULT' | null;
}

export type ConstraintKind = 'primary key' | 'unique' | 'foreign key' | 'check' | 'exclusion';

export interface ConstraintInfo {
  name: string;
  kind: ConstraintKind;
  definition: string;
}

export interface NamedDefinition {
  name: string;
  definition: string;
}

/** One GRANT: on the whole table (columns null) or on the listed columns only. */
export interface GrantInfo {
  grantee: string;
  privileges: string[];
  columns: string[] | null;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: NamedDefinition[];
  triggers: NamedDefinition[];
  grants: GrantInfo[];
}

export interface SchemaSnapshot {
  kind: TierKind;
  schemaGrants: GrantInfo[];
  functions: NamedDefinition[];
  /** In creation order, which is migration order. */
  tables: TableInfo[];
}

/** The privilege order PostgreSQL itself uses in GRANT ALL. */
const PRIVILEGE_ORDER = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
  'USAGE',
  'CREATE',
];

/** Code-unit order: the same on every machine, whatever its locale. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function privilegeRank(p: string): number {
  const i = PRIVILEGE_ORDER.indexOf(p);
  return i === -1 ? PRIVILEGE_ORDER.length : i;
}

function sortPrivileges(privileges: Iterable<string>): string[] {
  return [...new Set(privileges)].sort(
    (a, b) => privilegeRank(a) - privilegeRank(b) || compareText(a, b),
  );
}

const CONSTRAINT_KINDS: Record<string, ConstraintKind> = {
  p: 'primary key',
  u: 'unique',
  f: 'foreign key',
  c: 'check',
  x: 'exclusion',
};

/** Definitions are read with search_path = public; drop the schema prefix PostgreSQL still adds
 *  in a few places (index, function and trigger definitions), so every file reads the same way. */
function unqualify(definition: string): string {
  return definition.replace(/\bpublic\./g, '').trimEnd();
}

const GRANTEE_SQL = `CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END`;

/**
 * Objects this reader does not render. Rather than leave them out silently, it refuses, so a
 * migration that adds a view, a type or a stand-alone sequence makes the schema tool fail until it
 * is taught to show them.
 */
async function assertOnlySupportedObjects(client: pg.ClientBase): Promise<void> {
  const { rows } = await client.query<{ what: string }>(`
    SELECT c.relkind::text || ' ' || c.relname AS what
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind NOT IN ('r', 'p', 'i')
       AND NOT (c.relkind = 'S' AND EXISTS (
         SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i'))
    UNION ALL
    SELECT 'type ' || t.typname
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' AND t.typelem = 0 AND t.typrelid = 0
    UNION ALL
    SELECT 'policy ' || p.polname
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
    UNION ALL
    SELECT 'extension ' || e.extname
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE n.nspname = 'public'
    ORDER BY 1`);
  if (rows.length > 0) {
    throw new Error(
      `the schema tool does not render these objects yet: ${rows.map((r) => r.what).join(', ')}`,
    );
  }
}

async function readGrants(
  client: pg.ClientBase,
  tableOid: number,
): Promise<{ table: GrantInfo[]; column: GrantInfo[] }> {
  const tableRows = await client.query<{ grantee: string; privilege: string }>(
    `SELECT ${GRANTEE_SQL} AS grantee, a.privilege_type AS privilege
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = $1 AND a.grantee <> c.relowner`,
    [tableOid],
  );
  const byGrantee = new Map<string, string[]>();
  for (const r of tableRows.rows) {
    const list = byGrantee.get(r.grantee) ?? [];
    list.push(r.privilege);
    byGrantee.set(r.grantee, list);
  }
  const table = [...byGrantee.keys()].sort().map((grantee) => ({
    grantee,
    privileges: sortPrivileges(byGrantee.get(grantee) ?? []),
    columns: null,
  }));

  const columnRows = await client.query<{ grantee: string; privilege: string; column: string }>(
    `SELECT ${GRANTEE_SQL} AS grantee, a.privilege_type AS privilege, att.attname AS column
       FROM pg_attribute att
       JOIN pg_class c ON c.oid = att.attrelid
       CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE att.attrelid = $1 AND a.grantee <> c.relowner
      ORDER BY att.attnum`,
    [tableOid],
  );
  const byKey = new Map<string, { grantee: string; privilege: string; columns: string[] }>();
  for (const r of columnRows.rows) {
    const key = `${r.grantee}\0${r.privilege}`;
    const entry = byKey.get(key) ?? { grantee: r.grantee, privilege: r.privilege, columns: [] };
    entry.columns.push(r.column);
    byKey.set(key, entry);
  }
  const column = [...byKey.values()]
    .sort(
      (a, b) =>
        compareText(a.grantee, b.grantee) ||
        privilegeRank(a.privilege) - privilegeRank(b.privilege),
    )
    .map((e) => ({ grantee: e.grantee, privileges: [e.privilege], columns: e.columns }));
  return { table, column };
}

async function readTable(client: pg.ClientBase, oid: number, name: string): Promise<TableInfo> {
  const columns = await client.query<{
    name: string;
    type: string;
    not_null: boolean;
    default: string | null;
    identity: string;
  }>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS default,
            a.attidentity::text AS identity
       FROM pg_attribute a
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [oid],
  );
  // contype 'n' (PostgreSQL 18 stores NOT NULL as constraints too) is shown on the column instead.
  const constraints = await client.query<{ name: string; type: string; definition: string }>(
    `SELECT conname AS name, contype::text AS type, pg_get_constraintdef(oid, true) AS definition
       FROM pg_constraint
      WHERE conrelid = $1 AND contype <> 'n'
      ORDER BY CASE contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 WHEN 'c' THEN 3
               ELSE 4 END, conname`,
    [oid],
  );
  // Indexes a constraint creates are already shown by that constraint.
  const indexes = await client.query<{ name: string; definition: string }>(
    `SELECT i.relname AS name, pg_get_indexdef(x.indexrelid) AS definition
       FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
      WHERE x.indrelid = $1
        AND NOT EXISTS (SELECT 1 FROM pg_constraint c
                         WHERE c.conindid = x.indexrelid AND c.conrelid = x.indrelid
                           AND c.contype IN ('p', 'u', 'x'))
      ORDER BY i.relname`,
    [oid],
  );
  // Internal triggers are the ones foreign keys create.
  const triggers = await client.query<{ name: string; definition: string }>(
    `SELECT tgname AS name, pg_get_triggerdef(oid, true) AS definition
       FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal ORDER BY tgname`,
    [oid],
  );
  const grants = await readGrants(client, oid);

  return {
    name,
    columns: columns.rows.map((c) => ({
      name: c.name,
      type: c.type,
      notNull: c.not_null,
      default: c.default,
      identity: c.identity === 'a' ? 'ALWAYS' : c.identity === 'd' ? 'BY DEFAULT' : null,
    })),
    constraints: constraints.rows.map((c) => {
      const kind = CONSTRAINT_KINDS[c.type];
      if (kind === undefined) throw new Error(`unknown constraint type ${c.type} on ${name}`);
      return { name: c.name, kind, definition: unqualify(c.definition) };
    }),
    indexes: indexes.rows.map((i) => ({ name: i.name, definition: unqualify(i.definition) })),
    triggers: triggers.rows.map((t) => ({ name: t.name, definition: unqualify(t.definition) })),
    grants: [...grants.table, ...grants.column],
  };
}

/** The whole public schema of the database `client` is connected to. */
export async function introspectSchema(
  client: pg.ClientBase,
  kind: TierKind,
): Promise<SchemaSnapshot> {
  await client.query(`SELECT set_config('search_path', 'public', false)`);
  await assertOnlySupportedObjects(client);

  const schemaGrants = await client.query<{ grantee: string; privilege: string }>(
    `SELECT ${GRANTEE_SQL} AS grantee, a.privilege_type AS privilege
       FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
      WHERE n.nspname = 'public' AND a.grantee <> n.nspowner`,
  );
  const schemaByGrantee = new Map<string, string[]>();
  for (const r of schemaGrants.rows) {
    schemaByGrantee.set(r.grantee, [...(schemaByGrantee.get(r.grantee) ?? []), r.privilege]);
  }

  const functions = await client.query<{ name: string; definition: string }>(
    `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' ORDER BY p.proname`,
  );

  // Creation order (oids are handed out in order), so tables appear in migration order.
  const tables = await client.query<{ oid: string; name: string }>(
    `SELECT c.oid::int8::text AS oid, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.oid::int8`,
  );
  const tableInfos: TableInfo[] = [];
  for (const t of tables.rows) tableInfos.push(await readTable(client, Number(t.oid), t.name));

  return {
    kind,
    schemaGrants: [...schemaByGrantee.keys()].sort().map((grantee) => ({
      grantee,
      privileges: sortPrivileges(schemaByGrantee.get(grantee) ?? []),
      columns: null,
    })),
    functions: functions.rows.map((f) => ({ name: f.name, definition: unqualify(f.definition) })),
    tables: tableInfos,
  };
}
