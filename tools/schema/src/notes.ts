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
      "Thirteen entry types (a CHECK); `demo_year` (Phase 5a) carries federal's signed " +
        '"Start next year" record word for word, and `count_basis` (Phase 5b) federal\'s signed ' +
        'count basis.',
    ],
  },
  ballots: {
    holds:
      'Accepted ballots (Phase 4b, DESIGN §10.3). A row is the cast request exactly as accepted by ' +
      "the shared intake: the ElGamal-encrypted choices with their zero-knowledge proofs, signed by the voter's " +
      "voting passkey under an anonymous alias. `tc` is the ballot's tracking code (its hash).",
    protection: [
      'Encrypted: no tier can read a choice. Only the four trustees together can decrypt, and only ' +
        'the totals (DESIGN §8, §12).',
      'No name or voter id: only the alias. The link from alias to voter exists only at the county ' +
        'and is deleted at close (DESIGN §13.1).',
      'Every accepted ballot is also a board entry (`board_seq`), and the three tiers compare their ' +
        'copies (the reconciler, DESIGN §11).',
      'No signature is stored: `received_at` is written in milliseconds, so the row regenerates the ' +
        "tier's identical signed confirmation for a replayed cast and for Check my vote.",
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
      'admin (a bootstrap code). A voter code for a registration with a passphrase ' +
      '(`passphrase_key_id`) is a mailed letter: 16 characters, 14 days, and enrolling needs a ' +
      'proof of that passphrase too; other codes have 12 characters and last 15 minutes.',
    protection: [
      'Stored only as a hash (`code_hash`): the database never holds a usable code. Version 2 ' +
        '(`code_hash_version`, every code issued since the enrollment passphrase) is HMAC-SHA256 ' +
        "under a key derived from the tier's signing key, which is not in the database, so a copy " +
        'of the table alone cannot be used to check a guessed code. Version 1 (a tagged SHA-256, ' +
        'older rows) keeps working until the code is used or expires.',
      'They expire, are single use, and count failed attempts (`attempts`: ceremonies started and ' +
        'failed passkey checks).',
      'Wrong passphrase proofs count separately (`proof_failures`): the fifth cancels the code ' +
        '(`superseded_at`), recorded on the application by the county.',
      'Counters and stamps only move forward: a trigger refuses lowering `attempts` or ' +
        '`proof_failures` or changing a set `used_at` or `superseded_at` (`VS007`), for the owner ' +
        'role too. A passphrase key goes only with a voter code and a version 2 hash (CHECKs).',
    ],
  },
  sessions: {
    holds: 'Signed-in sessions.',
    protection: [
      'Only a hash of the session token is stored (`token_hash`), so a database leak gives no usable ' +
        'sessions.',
      'Sessions expire and can be revoked.',
      "At a county, applying an election's CLOSED record ends every voter session and sets its " +
        'times (created, last seen, expiry, revoked) to the close time, so sign-in times cannot be ' +
        "matched against the roster's and the ballots' times to re-link voters to aliases.",
    ],
  },
  passphrase_keys: {
    holds:
      'The public half of a passphrase key (Ed25519), with its salt and Argon2id parameters, one ' +
      "per application: the voter's browser derives the key from the passphrase chosen when " +
      "registering. Never the passphrase or the key's secret half.",
    protection: [
      'Append-only (`VS001`), for the owner role too.',
      'A leak allows only an offline Argon2id search per guessed passphrase, and a live enrollment ' +
        'code is needed too. The salt is released only to the holder of a valid code.',
      'Unused at state and federal.',
    ],
  },
  enrollment_proof_challenges: {
    holds:
      'One-time challenges for the passphrase proof: the browser signs one with the passphrase key ' +
      'before a code may start a passkey enrollment. Stored as a tagged hash, 120 seconds, at most ' +
      'one open per code.',
    protection: [
      'Single use and bound to one code, so a recorded proof cannot be replayed or used with ' +
        'another code.',
      'Expired rows are deleted: one of the few tables where the app role may `DELETE`.',
    ],
  },
  webauthn_challenges: {
    holds:
      'Random challenges for passkey sign-in and enrollment, and for creating a voting passkey ' +
      '(`voting_key`, bound to the session and the election), each tied to its flow and to what ' +
      'started it.',
    protection: [
      'Single use and short-lived, so a recorded passkey response cannot be replayed.',
      'Expired rows are deleted: one of the few tables where the app role may `DELETE`.',
      'A `voting_key` row never names an alias. It is deleted when the voting passkey is stored, ' +
        'and every remaining one of the election is deleted when the county applies CLOSED.',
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
      'address, licence number and last four SSN digits (all fictional in this project). ' +
      'Registration is per year (`registration_year`, Phase 5a): a voter applies again every year, ' +
      "and a renewal links the new year's row to the same account (principal) and passkeys, so one " +
      'account holds at most one application per year. `passphrase_key_id`: the passphrase key ' +
      "filed with the application (null for a legacy one); a voter code is bound to the account's " +
      "newest application's key, a recovery code to the recovery application's.",
    protection: [
      'Personal data stays at the county and its state: it never reaches the board or federal.',
      "The applicant's status token is stored only as a hash (`status_token_hash`).",
      "The app role can update only the decision fields, never the applicant's identity, the " +
        "application's year or its passphrase key.",
      'CHECKs tie every status to the reasons it allows, so a row cannot claim an impossible state.',
      'Rows of past years are kept, marked by year; nothing is purged.',
    ],
  },
  application_events: {
    holds:
      "The county's audit trail: every application status change and every registrar action on a " +
      "voter's credentials (enrollment code issued, passkey recovery), with the registrar's id, " +
      'and every code the county cancelled after five wrong passphrases ' +
      "(`enrollment_code_cancelled`, actor `county`, on the application that owns the code's " +
      'passphrase key).',
    protection: [
      'Every registrar power leaves an attributable row (THREAT_MODEL R-1).',
      'A cancellation row holds no secret: only the action, the reason and the time.',
    ],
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
      'in-state duplicates; `fp` is the keyed fingerprint sent to federal for the cross-state check. ' +
      'Per year (`registration_year`, Phase 5a): a licence number is unique within a year, and a ' +
      'renewal gets a new random statewide id every year.',
    protection: [
      '`fp` is an HMAC under K_states, a key only the states hold, so federal cannot reverse it to ' +
        'an identity (DESIGN §5). From 2027 on the year is part of its input, so the same person ' +
        'has a different `fp` every year.',
      'The app role can update only the status fields, never the year.',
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
      'state, statewide id and registration year.',
    protection: [
      'Federal holds no personal data: only fingerprints it cannot reverse, because it never has ' +
        'K_states.',
      'Matched only within one year (the year is in the HMAC input and in the match key, ' +
        '`fingerprints_by_year_fp`), so federal cannot link one person across years ' +
        '(THREAT_MODEL S43); cross-state duplicates within a year are still caught.',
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
  roster_keys: {
    holds:
      'The roster (DESIGN §10.1): the public key of each voting passkey under its anonymous alias, ' +
      "per election and county, at all three tiers that hold the county. Each row points at this tier's " +
      "`roster_entry` board entry and at the county's (`county_board_seq`).",
    protection: [
      'Public (`GET /roster`) and holds no name or voter id: only the alias and the key.',
      'A key can only be revoked, once; every other change is refused (`VS001`), and no row can be ' +
        'deleted. At most one active key per alias (a partial unique index).',
      'A credential id is never reused: not across elections, and never as a login passkey.',
      "A state or federal stores a key only from the county's own signed board entry, sent with a " +
        'tier-signed request.',
    ],
  },
  spoiled_ballots: {
    holds:
      'Tracking codes of ballots the voter audited (spoiled) instead of casting (DESIGN §8.5), with ' +
      'their board entry.',
    protection: [
      'A spoiled tracking code can never be cast, and a cast one can never be spoiled.',
      'Append-only (`VS001`). Only the tracking code is posted, never the revealed randomness.',
    ],
  },
  alias_links: {
    holds:
      'County only: which voter (principal) holds which anonymous alias in an election (DESIGN ' +
      '§10.1). Deliberately no timestamp column.',
    protection: [
      'The only table at any tier that holds a voter id together with an alias or a voting key ' +
        '(THREAT_MODEL S24), and the only table where the app role may `DELETE` voting data.',
      'Deletable only once the election is CLOSED (a trigger, `VS004`); a new link only while it is ' +
        'OPEN (`VS005`). Applying CLOSED deletes every link of the election in the same transaction ' +
        'and records the count on the board (`alias_links_deleted`; THREAT_MODEL R-15).',
    ],
  },
  roster_pushes: {
    holds:
      "County only: which of the county's roster entries its state and federal have acknowledged " +
      '(the voting-passkey call and its retry loop).',
    protection: [
      'No alias and no voter id: the board entry (`county_board_seq`) holds the content.',
      'Each acknowledgement is set once and never changed (`VS001`); no row can be deleted.',
    ],
  },
  election_admin_actions: {
    holds: "Federal's audit trail: every election admin action with the admin's id.",
    protection: [
      'Every admin power leaves an attributable row, like registrar actions do.',
      "Phase 5b adds the count's actions: start_count, shares, certify, and shares_refused for a " +
        'refused (false) decryption share upload, so even a refused attempt leaves an attributable ' +
        'row (THREAT_MODEL S16).',
    ],
  },
  election_ballot_options: {
    holds: 'Which optional ballot options (for example Team C) an election includes.',
    protection: ['Public, no personal data.'],
  },
  election_ballot_labels: {
    holds:
      "Each election's name and team names, chosen when it was created (Phase 5a): `title`, and " +
      '`option_labels` with every option on its ballot as `{ contestId, optionId, label }`.',
    protection: [
      'Public free text, no personal data. Bounded by the create request schema (1-40 characters ' +
        'per name, 1-80 for the title, no control or bidi characters, unique per contest ignoring ' +
        'case), and checked again by every verifier from the signed manifest.',
      'Append-only (`VS001`): one row per election, never changed.',
    ],
  },
  demo_year_records: {
    holds:
      "Federal's signed records that move the demo to a later year (Start next year, Phase 5a), " +
      "at every tier, each with this tier's `demo_year` board entry.",
    protection: [
      'Stored only after the signature is verified against the pinned federal key.',
      'Forward only: a record for a year that is not after every stored one is refused (`VS006`).',
      'Append-only (`VS001`).',
      'Ignored while `DEMO_YEAR_ENABLED` is off at this tier: its current year is then the calendar ' +
        'year.',
    ],
  },
  demo_year_actions: {
    holds: 'Federal only: which election admin started which demo year (Phase 5a).',
    protection: [
      'Every "Start next year" leaves an attributable row, like the election admin actions.',
      'Append-only (`VS001`).',
    ],
  },
  count_basis: {
    holds:
      "Federal's signed count basis for an election (Phase 5b, DESIGN §12): for each county what " +
      'federal saw at the county, its state and itself, the two-of-three outcome and the agreed ' +
      'sealed totals. Federal stores the one it signed; every state and county stores it only ' +
      "after re-checking it against its own snapshot and federal's, with its re-check in `checks`.",
    protection: [
      'Stored by a state or county only after the signature is verified against the pinned ' +
        'federal key.',
      'A different signed basis for the same election later is logged as equivocation, never ' +
        'stored.',
      'Append-only (`VS001`).',
      'Holds sealed totals and digests, no personal data.',
    ],
  },
  decryption_shares: {
    holds:
      "The trustees' decryption shares (one per trustee, county, contest and option) this tier " +
      'verified, each with its Chaum–Pedersen proof (DESIGN §8.6).',
    protection: [
      'Every proof is verified by this tier before it is stored (federal at upload, every state ' +
        'and county again when it pulls them).',
      "A trustee's set is stored all or nothing.",
      'Public data: a share alone reveals nothing.',
      'Append-only (`VS001`).',
    ],
  },
  results: {
    holds:
      "This tier's result per county (Phase 5b): counted (the decrypted counts of the agreed " +
      "totals, when this tier's own totals equal them), disputed (they differ; no numbers) or " +
      'withheld.',
    protection: [
      "Each row is a signed `result` board entry anyone can verify against the tier's key.",
      'Only per-county totals are ever decrypted, never a ballot.',
      'Append-only (`VS001`).',
    ],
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
  vs_roster_keys_revoke_only:
    'Lets a roster key change only from active to revoked, once, with nothing else changed ' +
    '(SQLSTATE `VS001` otherwise).',
  vs_roster_pushes_ack_only:
    'Lets a roster push row change only by setting each receiver acknowledgement once (SQLSTATE ' +
    '`VS001` otherwise).',
  vs_alias_links_insert_guard:
    'Refuses a new alias link unless the election is OPEN at this county (SQLSTATE `VS005`).',
  vs_demo_year_forward_only:
    'Refuses a demo year record unless its year is after every stored one (SQLSTATE `VS006`), so ' +
    'the demo year only moves forward. It fires for the owner role too.',
  vs_enrollment_code_forward_only:
    "Keeps an enrollment code's counters and stamps moving forward: refuses lowering `attempts` " +
    'or `proof_failures`, or changing a `used_at` or `superseded_at` once set (SQLSTATE `VS007`), ' +
    'so a cancelled or used code cannot be revived. It fires for the owner role too.',
  vs_alias_links_delete_guard:
    'Refuses deleting an alias link unless the election is CLOSED or later and its CLOSED record ' +
    'is stored (SQLSTATE `VS004`). It fires for the owner role too.',
};
