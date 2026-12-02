// Hand-written explanations for docs/SCHEMA.md: what each table and function is for, and what
// protects it. Everything mechanical (columns, constraints, grants, triggers) is read from the
// database; these notes add only the "why" the catalog can't hold. The schema test fails when a
// table or function has no note, or a note names one that no longer exists, so they can't go stale
// silently.

export interface TableNote {
  /** What a row is, in one or two sentences. */
  holds: string;
  /** Security measures the catalog alone doesn't show (hashing, encryption, where PII lives). */
  protection: string[];
}

export const TABLE_NOTES: Readonly<Record<string, TableNote>> = {
  schema_migrations: {
    holds:
      'Which migration files have run on this database, with the SHA-256 of each file. Created by ' +
      'the migration runner, not by a migration.',
    protection: [
      'The runner refuses to start if a file that already ran was edited afterwards, so the schema ' +
        "can't drift silently from the code.",
      'The app role has no privilege on it at all.',
    ],
  },
  board_head: {
    holds:
      "The tip of this tier's public board: a single row (`id = 1`) with the last sequence number " +
      'and entry hash. The migration inserts that row with sequence 0 and an all-zero hash.',
    protection: [
      'Every append locks this row inside its transaction, so two appends queue instead of forking ' +
        'the chain.',
    ],
  },
  board_entries: {
    holds:
      "This tier's public bulletin board (DESIGN §13.2): a hash chain where every entry commits to " +
      "the one before it and is signed with the tier's Ed25519 key. Anyone can download it with " +
      '`GET /board`.',
    protection: [
      'Holds no personal data: aliases and ids, never names.',
      'The database refuses an entry that does not extend the chain (`VS002`), even if the ' +
        "application's lock were bypassed.",
      'Anyone can recompute every hash and signature (`verifyChain`), so an edit made by someone ' +
        'with full database access is still detected (THREAT_MODEL S03).',
    ],
  },
  ballots: {
    holds:
      'Accepted ballots, filled once voting is built (Phase 4b). A row is the cast request exactly ' +
      "as accepted: the ElGamal-encrypted choices with their zero-knowledge proofs, signed by the voter's " +
      "voting passkey under an anonymous alias. `tc` is the ballot's tracking code (its hash).",
    protection: [
      'Encrypted: no tier can read a choice. Only the four trustees together can decrypt, and only ' +
        'the totals (DESIGN §8, §12).',
      'No name or voter id: only the alias. The link from alias to voter exists only at the county ' +
        'and is deleted at close (DESIGN §13.1).',
      'Every accepted ballot is also a board entry (`board_seq`), and the three tiers compare their ' +
        'copies (the reconciler, DESIGN §11).',
    ],
  },
  totals: {
    holds:
      'Sealed running totals: for each option, the sum of every active encrypted ballot. ElGamal ' +
      'adds up while encrypted, so the tier counts without decrypting anything (DESIGN §11.1).',
    protection: [
      'Per-candidate numbers stay sealed until the trustees decrypt them after close.',
      'Two tiers holding the same ballots hold byte-identical totals, so they can be compared ' +
        'without unsealing them.',
    ],
  },
  counters: {
    holds:
      'Public turnout numbers per county and election: `ballot_count` is how many aliases have an ' +
      'active ballot, `submission_count` how many ballots were cast, re-votes included.',
    protection: [
      'Published at `GET /counts` and compared across tiers. A county reporting more ballots than ' +
        'registered voters is a cheating flag (DESIGN §11.4).',
    ],
  },
  alerts: {
    holds:
      'Problems the reconciler found when comparing this tier with the others, for example a ballot ' +
      'one tier has and another lacks.',
    protection: [
      'Every alert is also a board entry (`board_seq`), so it cannot be removed quietly.',
      "The app role may change only an alert's `status` and `updated_at`, never what it says.",
    ],
  },
  election_state: {
    holds:
      "Each election's current lifecycle state (DRAFT, KEY_CEREMONY, OPEN, CLOSED, TALLYING, " +
      'CERTIFIED) and its manifest. The only mutable election table: the history is in ' +
      '`election_records`.',
    protection: [
      "States and counties change it only after verifying federal's signed record for that step " +
        '(DESIGN §7).',
    ],
  },
  tier_info: {
    holds:
      'Which tier this database belongs to. The first service to start writes it; a different tier ' +
      'pointed at the same database later refuses to start.',
    protection: ["Stops a configuration mistake from mixing two tiers' data in one database."],
  },
  principals: {
    holds:
      'Everyone who signs in with a passkey: voters and registrars at a county, election admins at ' +
      'federal. A random id, a random 32-byte WebAuthn user handle and a short label.',
    protection: [
      'No name, e-mail or password: sign-in is by passkey only.',
      'Extra CHECKs narrow the roles: a county accepts only voters and registrars, federal only ' +
        'election admins.',
    ],
  },
  passkeys: {
    holds:
      "Passkey public keys (COSE format) for each principal. The private key never leaves the person's " +
      'device (WebAuthn).',
    protection: [
      'Public keys only: a database leak gives nothing to sign in with.',
      "The app role can update usage and revocation fields only, so it can never swap a person's key.",
      'Every enrollment and revocation is a board entry (`enroll_board_seq`, `revoke_board_seq`).',
    ],
  },
  enrollment_codes: {
    holds:
      'One-time codes for creating a passkey: first enrollment, recovery, or the first registrar or ' +
      'admin (a bootstrap code).',
    protection: [
      'Stored only as a tagged SHA-256 hash (`code_hash`): the database never holds a usable code.',
      'They expire, are single use, and count failed attempts.',
    ],
  },
  sessions: {
    holds: 'Signed-in sessions.',
    protection: [
      'Only a hash of the session token is stored (`token_hash`), so a database leak gives no usable ' +
        'sessions.',
      'Sessions expire and can be revoked.',
    ],
  },
  webauthn_challenges: {
    holds:
      'Random challenges for passkey sign-in and enrollment, each tied to its flow and to what ' +
      'started it.',
    protection: [
      'Single use and short-lived, so a recorded passkey response cannot be replayed.',
      'Expired rows are deleted: one of the few tables where the app role may `DELETE`.',
    ],
  },
  election_records: {
    holds:
      'Every lifecycle step federal signed (create, key ceremony, open, close and later steps), ' +
      'stored exactly as signed, at every tier.',
    protection: [
      'CHECKs pin the order (record n moves the election into the n-th state) and tie the stored ' +
        'fields to the signed record; a trigger refuses a step whose predecessor is missing (`VS003`).',
      "Anyone can verify each record with federal's public key.",
    ],
  },
  election_manifests: {
    holds:
      "The election's manifest signed by federal: the ballot, the trustees' public keys, the joint " +
      'encryption key and the tier keys (DESIGN §7).',
    protection: [
      'At most one per election, ever: a different manifest later is refused as equivocation.',
      'Every tier and every browser checks the signature against the pinned federal key.',
    ],
  },
  applications: {
    holds:
      'Voter registration applications. This is where personal data lives: name, date of birth, ' +
      'address, licence number and last four SSN digits (all fictional in this project).',
    protection: [
      'Personal data stays at the county and its state: it never reaches the board or federal.',
      "The applicant's status token is stored only as a hash (`status_token_hash`).",
      "The app role can update only the decision fields, never the applicant's identity.",
      'CHECKs tie every status to the reasons it allows, so a row cannot claim an impossible state.',
    ],
  },
  application_events: {
    holds:
      "The county's audit trail: every application status change and every registrar action on a " +
      "voter's credentials (enrollment code issued, passkey recovery), with the registrar's id.",
    protection: ['Every registrar power leaves an attributable row (THREAT_MODEL R-1).'],
  },
  sync_cursors: {
    holds:
      "How far this tier has read a peer's event feed: a county reads its state's " +
      "`registry_events`, a state reads federal's `fingerprint_flags`.",
    protection: ['Holds only a position, no data.'],
  },
  dmv_records: {
    holds:
      "The state's simulated DMV, which the state checks applications against. Every identity is " +
      'fictional.',
    protection: [
      'Seeded by the owner role; the app role can only read it.',
      'Never leaves the state.',
    ],
  },
  registrations: {
    holds:
      "The state's authoritative voter registry, with each voter's statewide id. `name_key` finds " +
      'in-state duplicates; `fp` is the keyed fingerprint sent to federal for the cross-state check.',
    protection: [
      '`fp` is an HMAC under K_states, a key only the states hold, so federal cannot reverse it to ' +
        'an identity (DESIGN §5).',
      'The app role can update only the status fields.',
    ],
  },
  registry_events: {
    holds:
      "Every status a registration takes, in order. Counties pull their own voters' events by " +
      'cursor.',
    protection: [
      'Inserted only under an advisory lock, so ids become visible in order and a county never ' +
        'skips an event.',
    ],
  },
  fingerprints: {
    holds:
      "Federal's cross-state duplicate check: one keyed fingerprint per state registration, with the " +
      'state and statewide id.',
    protection: [
      'Federal holds no personal data: only fingerprints it cannot reverse, because it never has ' +
        'K_states.',
    ],
  },
  fingerprint_flags: {
    holds:
      "Registrations whose fingerprint matched another state's. States pull theirs by cursor and " +
      'send the voter to review.',
    protection: ['Inserted only under an advisory lock, so ids become visible in order.'],
  },
  states_key_check: {
    holds:
      'One row pinning which K_states the states use: an HMAC of a fixed public string, which ' +
      'reveals nothing about the key.',
    protection: [
      'A state using a different key is refused (`states_key_mismatch`) instead of silently missing ' +
        'every cross-state duplicate (THREAT_MODEL S10).',
    ],
  },
  election_trustee_keys: {
    holds:
      "Each trustee's public key for an election, with its proof of knowledge: a zero-knowledge " +
      'proof that the trustee holds the matching secret.',
    protection: [
      'Federal verifies every proof before accepting a key, which blocks a rogue-key attack on the ' +
        'joint key (THREAT_MODEL S15).',
      'Public data: no secret key is ever stored in any database.',
    ],
  },
  election_admin_actions: {
    holds: "Federal's audit trail: every election admin action with the admin's id.",
    protection: ['Every admin power leaves an attributable row, like registrar actions do.'],
  },
  election_ballot_options: {
    holds: 'Which optional ballot options (for example Team C) an election includes.',
    protection: ['Public, no personal data.'],
  },
};

export const FUNCTION_NOTES: Readonly<Record<string, string>> = {
  vs_reject_modification:
    'The append-only guard. Attached as a `BEFORE UPDATE OR DELETE` row trigger and a ' +
    '`BEFORE TRUNCATE` statement trigger, it refuses every change to a stored row with ' +
    'SQLSTATE `VS001`. It fires for the owner role too.',
  vs_board_check_link:
    "Refuses a board entry whose `prev_hash` isn't the previous entry's hash, or that leaves a " +
    'gap (SQLSTATE `VS002`).',
  vs_election_record_check_link:
    'Refuses a lifecycle record whose predecessor is missing (SQLSTATE `VS003`).',
};
