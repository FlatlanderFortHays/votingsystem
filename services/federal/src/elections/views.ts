// Federal's public election reads (spec 9.2): GET /elections and GET /elections/:electionId, also
// the body of every admin action's answer. Built from the same tables the followers verify: the
// signed manifest and signed records are the evidence; state and manifestHash are convenience
// copies nobody has to trust. includeOptional (the create request's choice of optional ballot
// options, 0303) is unsigned too: verifiers read the choice off the signed manifest instead
// (matchTemplateContests). Phase 5a: ElectionDetail.title is the election's own name (0304's
// election_ballot_labels), else the template's; the team names are read off the signed manifest.
import { z } from 'zod';
import { listElectionRecords, readElectionHead } from '@vs/server-core/lifecycle';
import type { Queryable } from '@vs/server-core';
import {
  listTrustees,
  MAX_ELECTION_LIST,
  MAX_OPTION_REFS,
  ElectionTitleSchema,
  OptionLabelRefSchema,
  OptionRefSchema,
  TrusteePublicKeySchema,
  type ElectionDetail,
  type ElectionState,
  type ElectionSummary,
  type JurisdictionsConfig,
  type OptionLabelRef,
  type OptionRef,
  type TrusteeSlot,
} from '@vs/shared';
import { bytesToB64u } from '@vs/crypto/ledger';

export const ELECTION_LIST_LIMIT = MAX_ELECTION_LIST;

const StoredIncludeOptionalSchema = z.array(OptionRefSchema).max(MAX_OPTION_REFS);

/**
 * The optional ballot options an election's create request included (template order, as stored).
 * [] for an election with no election_ballot_options row (created before 0303). A row that does not
 * parse throws (a 500): federal never builds or reports a ballot from a value it cannot read.
 */
export async function readIncludeOptional(q: Queryable, electionId: string): Promise<OptionRef[]> {
  const { rows } = await q.query<{ include_optional: unknown }>(
    'SELECT include_optional FROM election_ballot_options WHERE election_id = $1',
    [electionId],
  );
  const row = rows[0];
  return row === undefined ? [] : StoredIncludeOptionalSchema.parse(row.include_optional);
}

const StoredOptionLabelsSchema = z.array(OptionLabelRefSchema).max(MAX_OPTION_REFS);

/**
 * The election's name and team names chosen at create (every option on its ballot, template
 * order). null for an election with no election_ballot_labels row (created before 0304: the
 * template's title and labels). A row that does not parse throws (a 500).
 */
export async function readBallotLabels(
  q: Queryable,
  electionId: string,
): Promise<{ title: string; optionLabels: OptionLabelRef[] } | null> {
  const { rows } = await q.query<{ title: string; option_labels: unknown }>(
    'SELECT title, option_labels FROM election_ballot_labels WHERE election_id = $1',
    [electionId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    title: ElectionTitleSchema.parse(row.title),
    optionLabels: StoredOptionLabelsSchema.parse(row.option_labels),
  };
}

/** null: no record 1 here (an unknown election). */
export async function readElectionDetail(
  q: Queryable,
  cfg: JurisdictionsConfig,
  electionId: string,
): Promise<ElectionDetail | null> {
  const head = await readElectionHead(q, electionId);
  if (head === null) return null;
  const records = await listElectionRecords(q, electionId);
  const first = records[0];
  if (first === undefined) return null;
  const { rows } = await q.query<{ trustee_id: string; trustee_key: unknown; uploaded_at: Date }>(
    'SELECT trustee_id, trustee_key, uploaded_at FROM election_trustee_keys WHERE election_id = $1',
    [electionId],
  );
  const uploaded = new Map(rows.map((r) => [r.trustee_id, r]));
  // One slot per configured trustee (config.trustees order), uploaded or not.
  const trustees = listTrustees(cfg).map((t): TrusteeSlot => {
    const row = uploaded.get(t.id);
    return row === undefined
      ? { trusteeId: t.id, key: null, uploadedAt: null }
      : {
          trusteeId: t.id,
          key: TrusteePublicKeySchema.parse(row.trustee_key),
          uploadedAt: row.uploaded_at.toISOString(),
        };
  });
  const labels = await readBallotLabels(q, electionId);
  return {
    electionId,
    title: labels?.title ?? cfg.ballotTemplate.title,
    includeOptional: await readIncludeOptional(q, electionId),
    state: head.state,
    createdAt: first.signed.record.at,
    updatedAt: head.updatedAt.toISOString(),
    trustees,
    manifest: head.manifest?.signed ?? null,
    manifestHash: head.manifest?.manifestHash ?? null,
    records: records.map((r) => r.signed),
  };
}

/**
 * Every election with a record 1: newest createdAt first, then electionId; at most 100. The state
 * is the last signed record's `to` (the append-only chain), not the mutable election_state cache.
 */
export async function listElectionSummaries(q: Queryable): Promise<ElectionSummary[]> {
  // record 1's `at` is a fixed-format ISO string, so it sorts chronologically as text.
  const { rows } = await q.query<{
    election_id: string;
    state: ElectionState;
    updated_at: Date;
    created_at: string;
    manifest_hash: Buffer | null;
  }>(
    `SELECT s.election_id,
            (SELECT l.to_state FROM election_records l
              WHERE l.election_id = s.election_id ORDER BY l.seq DESC LIMIT 1) AS state,
            s.updated_at, r.record->>'at' AS created_at, m.manifest_hash
     FROM election_state s
     JOIN election_records r ON r.election_id = s.election_id AND r.seq = 1
     LEFT JOIN election_manifests m ON m.election_id = s.election_id
     ORDER BY (r.record->>'at') COLLATE "C" DESC, s.election_id COLLATE "C"
     LIMIT $1`,
    [ELECTION_LIST_LIMIT],
  );
  return rows.map((r) => ({
    electionId: r.election_id,
    state: r.state,
    manifestHash: r.manifest_hash === null ? null : bytesToB64u(Uint8Array.from(r.manifest_hash)),
    createdAt: r.created_at,
    updatedAt: r.updated_at.toISOString(),
  }));
}
