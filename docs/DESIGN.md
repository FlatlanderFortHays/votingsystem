# VotingSystem: design

Status, 2026-11-30: §18 Must items 1–2 are built.
- Built: the workspace skeleton, config and keys, bootstrap SQL, server-core, the signed board, the
  reconciler, and the ballot cryptography package.
- Not built yet: registration, passkeys, voting, tally and the simulator.

This document is the source of truth for how the system works. When code and this document
disagree, fix one of them on purpose.

Companion docs: [THREAT_MODEL.md](THREAT_MODEL.md) (what we claim and how we test it) and
[REFERENCES.md](REFERENCES.md) (sources, cited here as [R#]).

---

## 1. Purpose and scope

This is a **simulated** online voting system built as a CSCI 625 (Security and Privacy) final project. It covers:

1. simulated voter registration;
2. simulated voting in counties;
3. county, state and federal databases that **each record every vote** and cross-check each other.

The project's claim is narrow and testable: on the properties listed in THREAT_MODEL.md, this
design is **more secure than mail-in voting**. It does not claim to match in-person voting, and it
does not claim to be ready for real elections. Expert consensus is that internet voting is not ready [R1][R12].
All voter identities are generated fakes. No real personal data ever enters the system.

## 2. Decisions (2026-11-30)

| Topic | Decision |
|---|---|
| Stack | TypeScript 7 everywhere. Node ≥ 22.12 (required by Vite 8), Fastify 5, `pg`, zod 4 and `node --test` + tsx on the servers. Vite + React 19 for the website. Dependency versions are pinned exactly. |
| Ballot security | End-to-end verifiable (E2E-V) [R13]: ballots are encrypted in the browser, totals are added up while encrypted, the key is split among trustees, and voters get receipts and a public board. |
| Vote recording | **Every vote goes to all 3 databases at once.** The voter's browser sends the same signed ballot to the county, state and federal servers, and each one verifies it independently. The voter sees three confirmations (§10.4). |
| Live counts | Each tier updates its count **immediately** on every vote. Per-candidate totals stay **sealed (encrypted) until polls close**, and the number of ballots cast is public and live. Confirmed by Patrick, 2026-11-30. (Unsealing after every vote would reveal each individual vote: subtract one total from the next.) |
| Voter login | WebAuthn passkeys [R15]. A voter can have several, and synced passkeys are fine. Lost passkeys are recovered by re-verifying with the county registrar. |
| Database | A Postgres server shared with other production services, reached over an SSH tunnel. The guardrails in §17 apply. Host-specific details are kept out of this public repo. |
| Hosting | Website on **Cloudflare Pages** (static build of `web/`, deployed automatically from `main`). Tier servers run on the database host and are published through a **Cloudflare Tunnel**, with one public hostname per tier instance (§3). |
| Repo | Public on GitHub. Secrets, keys and host details are never committed. |
| Scale | Jurisdictions come from `config/jurisdictions.json`; the default is 2 states and 3 counties (§3). |
| Team | Solo (Patrick). |

## 3. Jurisdictions and topology

The default `config/jurisdictions.json` uses made-up places:

| Tier | Id | Database | Dev port | Scope (whose ballots it holds) |
|---|---|---|---|---|
| Federal | `federal` | `vote_federal` | 8600 | every county |
| State | `aurora` | `vote_state_aurora` | 8610 | pine, cedar |
| State | `borealis` | `vote_state_borealis` | 8620 | harbor |
| County | `pine` (Aurora) | `vote_county_pine` | 8611 | pine |
| County | `cedar` (Aurora) | `vote_county_cedar` | 8612 | cedar |
| County | `harbor` (Borealis) | `vote_county_harbor` | 8621 | harbor |

Two states are the minimum to demonstrate cross-state duplicate detection. Two counties in one
state are the minimum to show a state adding up its counties.

Tier ids are bare (`pine`, not `county:pine`): key files are named `keys/<tierId>.key`, and `:` is
not allowed in Windows file names. The config also holds:
- the tier public keys;
- the dev and public origins;
- the names of the 3 test databases;
- `demoElection`, with fictional candidates and a Skip option in every contest.

**Each tier instance is a separate service** with its own database, database roles and signing
key. Tiers **only talk over HTTP APIs**, never by reading each other's databases. For development,
one launcher (`npm run dev`) starts all six instances on their own ports. That's a convenience
only: no instance shares state with another.

**Dev: one origin.** In dev the browser reaches every tier through the Vite dev server
(`localhost:5173`), which proxies:

```
/api/federal           -> :8600
/api/state/<stateId>   -> :86x0
/api/county/<countyId> -> :86xy
```

`localhost` counts as a secure context, so WebAuthn works without TLS, and the RP ID is `localhost`.

**Public: one site, separate tier hosts.**
- The website is served by Cloudflare Pages at **`https://votingsystem-61a.pages.dev`**. That
  hostname is the passkey **RP ID** for every county: `votingsystem-61a.pages.dev`. `pages.dev` is a
  public suffix, so the RP ID must be the full project hostname. A custom domain would mean a new
  RP ID, and every voter would need to enroll new passkeys.
- Pages build settings: root directory blank, build command `npm run build --workspace web`,
  output directory `web/dist`, and `NODE_VERSION=22`.
- Each tier instance has its own public HTTPS hostname through the Cloudflare Tunnel (`publicUrl` in
  config). The browser calls the three tiers **directly**, so a vote is three requests to three
  separate servers, visible in the browser's network tab.
- Tier servers allow CORS only from the production site origin, and verify WebAuthn with that
  origin and RP ID. Pages preview deployments are for checking the UI and don't talk to the
  production tiers.
- Every change to the production tunnel or host services needs Patrick's explicit approval (§17).

## 4. What each tier holds

| Data | County | State | Federal |
|---|---|---|---|
| Voter applications + PII | own voters | registry copy (authoritative, HAVA-style [R19]) | **no PII**, only keyed fingerprints (§5) |
| Simulated DMV records | – | yes (seeded) | – |
| Alias roster (alias + passkey public keys) | own county (and the private alias→voter link) | its counties | all counties |
| Ballots (full encrypted ballot, every contest) | own county | its counties | all counties |
| Sealed running totals, per county | own county | each of its counties | each county |
| Public board (hash-chained, signed) | yes | yes | yes |

Every tier stores the **whole** ballot, including contests that aren't "its" contests. That's what
lets the same county's numbers be compared in three places.

## 5. Registration

```
voter ──apply──▶ county ──(registrar approves)──▶ state ──fingerprint──▶ federal
                   ▲                                │ ◀──── ok / duplicate ─┘
                   └──────── statewide id / held ───┘
```

1. **Apply.** On the county portal the voter enters a generated fake identity: name, date of
   birth, address in the county, a fake driver's licence number and the last 4 of a fake SSN.
2. **DMV check.** The county asks the state `POST /dmv/verify`. The state checks the details
   against its seeded `dmv_records` table and returns match or no match.
3. **Registrar approval.** A registrar reviews the application in the registrar portal. This
   stands in for an in-person ID check. On approval, the county sends the record to its state,
   signed with the county's key.
4. **State registry.** The state checks the county's signature and the DMV match. It then dedups
   within the state: the same licence number, or the same normalized name and date of birth, counts
   as a duplicate. If it's clean, it assigns a random statewide voter id.
5. **Federal cross-state check.** The state computes
   `fp = HMAC-SHA256(K_states, normalize(name) | dob | ssn4)`. `K_states` is a key shared by the
   states and **not held by federal**, so federal can't brute-force identities from fingerprints. The
   state sends `{stateId, statewideId, fp}` to federal. If the same `fp` is active in another state,
   federal flags a duplicate. Both states then hold the registration as `pending_review`. This
   follows ERIC-style matching.
6. **Enrollment code.** Once fully approved, the registrar screen shows a one-time enrollment code
   (15-minute expiry). The voter uses it to enroll their first passkey, which simulates doing it at
   the office.

## 6. Passkeys

- Library: `@simplewebauthn/server` and `@simplewebauthn/browser`. RP ID = the web origin's host.
- `userVerification: 'required'` everywhere, so a PIN or biometric is needed and an unlocked phone alone isn't enough.
- Signature counters are **not** enforced, because synced passkeys report 0.
- **Voters** can enroll extra passkeys while logged in. **Recovery** (Should, §18): the voter
  re-proves their identity to the registrar, all their passkeys are revoked, and a new enrollment code is
  issued. Each revoke or enroll is a board entry, and the per-county recovery count is public.
- **Registrars and election admins** also use passkeys. The first admin enrolls with a one-time
  code printed by a CLI (`npm run admin:bootstrap -- --tier pine`).
- Simulated voters use `tools/virtual-authenticator`: a software P-256 authenticator that produces
  real WebAuthn registration and assertion responses. The servers run the same verification code
  for simulated and real voters.

## 7. Election lifecycle and manifest

`DRAFT → KEY_CEREMONY → OPEN → CLOSED → TALLYING → CERTIFIED`. Each step is a board entry at all three tiers.

1. **DRAFT.** The federal admin creates the election from config. Contests belong to a
   jurisdiction. In the demo there is one federal contest (President), one state contest each
   (Governor) and one county contest each (Sheriff). Every contest has a **Skip** option and
   **exactly one** selection (§8.3).
2. **KEY_CEREMONY.** Each trustee runs `tools/trustee keygen` (§8.2) and uploads their public key
   plus a proof of knowledge to federal. Federal computes the joint key.
3. **Manifest.** Federal signs the manifest: election id, contests, the ballot style for each county,
   the trustee public keys and proofs, joint key `K`, the open and close times, and the tier public
   keys. Every tier and the browser verify it against the **federal key pinned in config / the SPA build**.
4. **OPEN.** Each county publishes its alias roster (§10.1). Each tier accepts ballots only inside the
   manifest window and while its own state is OPEN.
5. **CLOSED.** Tiers reject new ballots. The final reconciliation (§11) must show every county
   matching at all three tiers **before** tallying can start.
6. **TALLYING → CERTIFIED** (§12).

## 8. Ballot cryptography

All primitives come from `@noble/curves` (ristretto255 [R18], Ed25519 [R20]) and `@noble/hashes`.
We **compose** standard constructions and never implement curve or hash primitives ourselves.
Notation is additive: `G` is the ristretto255 base point, `ℓ` the group order, and scalars live in `Z_ℓ`.

### 8.1 Fiat–Shamir challenges
```
c = SHA-512( lp("vs/fs/v1") ‖ lp(tag) ‖ lp(electionId) ‖ K
           ‖ u32(#context) ‖ lp(context ids…)
           ‖ u32(#statement) ‖ statement points…
           ‖ u32(#commitments) ‖ commitment points… )   read little-endian, mod ℓ
```
`lp(s)` is a length-prefixed UTF-8 string, and points are 32-byte ristretto encodings.
**Every challenge includes the full statement and the election context.** Leaving the statement
out is the "weak Fiat–Shamir" mistake that broke Helios's proofs [R7]. Each proof type uses its own
tag: `vs/pok/v1`, `vs/01/v1`, `vs/sum/v1` and `vs/dec/v1`.

**Encoding rules.**
- Scalars must be `< ℓ`.
- Every byte string has exactly one accepted base64url spelling.
- Verifiers never throw: any malformed input simply fails.
- The identity point is rejected as a ballot `α`, a trustee key or the joint key. It is allowed in
  totals and decryption shares, where it occurs naturally.

### 8.2 Key ceremony (n-of-n in MVP)
Trustee `i` picks a random `s_i` and publishes `K_i = s_i·G` with a Schnorr proof of knowledge:
pick a random `w`, set `A = w·G`, `c = H(vs/pok, electionId, i, K_i, A)` and `z = w + c·s_i`. A verifier checks
`z·G = A + c·K_i`. The joint key doesn't exist yet during the ceremony, so the transcript's `K`
slot holds the identity point. The **proof is required**: without it the last trustee could pick
`K_n = K' − ΣK_j` and control the whole key (a rogue-key attack). The joint key is `K = Σ K_i`.

The demo has one trustee per office: federal, aurora, borealis, pine, cedar and harbor. All six
are needed to decrypt (n-of-n), and in the demo Patrick holds every key file. k-of-n with Pedersen
DKG [R16] is Could (§18).

### 8.3 Encrypting a ballot
For each contest `c` and option `o`, the browser encrypts `m ∈ {0,1}` with exponential ElGamal [R4]:
pick a random `r`, set `α = r·G` and `β = m·G + r·K`.

- **0-or-1 proof** (a disjunctive Chaum–Pedersen proof [R5][R6]) shows that `(α, β)` encrypts 0
  (`β = r·K`) or 1 (`β − G = r·K`) without saying which.
  - Real branch `b = m`: `A_b = w·G`, `B_b = w·K`.
  - Simulated branch `1−b`: pick random `c_{1−b}` and `z_{1−b}`, then set
    `A_{1−b} = z_{1−b}·G − c_{1−b}·α` and `B_{1−b} = z_{1−b}·K − c_{1−b}·(β − (1−b)·G)`.
  - `c = H(vs/01, countyId, alias, contest, option, α, β, A_0, B_0, A_1, B_1)`, `c_b = c − c_{1−b}`, `z_b = w + c_b·r`.
  - Verify: `c_0 + c_1 = c`, and for `j ∈ {0,1}`: `z_j·G = A_j + c_j·α` and `z_j·K = B_j + c_j·(β − j·G)`.
- **Contest proof** shows the contest's selections add up to `L`: with `Σα = R·G` and `Σβ − L·G = R·K`, where `R = Σr`.
  - Chaum–Pedersen: `A = w·G`, `B = w·K`, `c = H(vs/sum, countyId, alias, contest, L, Σα, Σβ, A, B)`, `z = w + c·R`.
  - Verify: `z·G = A + c·Σα` and `z·K = B + c·(Σβ − L·G)`.
  - `packages/crypto` supports any `L`. The config and manifest fix `L = 1`, with Skip as an option.
- Together, the proofs stop a ballot from casting "5 votes" for one candidate, or from voting twice in one contest.
- Binding `countyId` and `alias` into both challenges stops a voter from copying someone else's
  ciphertexts and proofs into their own ballot. That copying is the Helios ballot-replay privacy
  attack, which lets the copier learn the other voter's choice from the tally.

### 8.4 Tracking code
`tc = SHA-256(JCS(body))`. `JCS` is JSON canonicalization [R21], and `body` is
`{electionId, countyId, styleId, contests: [{contestId, selections: [{optionId, α, β, proof01}], sumProof}]}`.
Points and scalars are base64url-encoded. The full `tc` is stored. The UI shows it in Crockford
base32: 52 characters in 13 groups of 4 (`7KQ2-M9XD-…`). The alphabet has no I, L, O or U, so the
code is hard to misread. When a code is typed back in, `O` reads as `0` and `I`/`L` as `1`.

### 8.5 Benaloh "cast or audit" [R2][R3]
The browser shows `tc` **before** it asks *Cast* or *Audit*. Because the device has committed first,
it can't tell which choice is coming.

- **Audit** reveals every `(m, r)`. The verifier recomputes `α` and `β`, compares them, and shows
  the selections. An audited `tc` is posted as spoiled and can never be cast. The voter then
  re-encrypts with fresh randomness.
- Auditing in the same page only checks the same code. The strong check is the **independent
  verifier CLI** (`tools/verifier`) or a second device (THREAT_MODEL R-3).

### 8.6 Decryption
For an aggregate ciphertext `(A, B)`, trustee `i` publishes `D_i = s_i·A`, with a Chaum–Pedersen
proof that `log_G K_i = log_A D_i` (tag `vs/dec`). The challenge context is
`(trusteeId, countyId, contestId, optionId)`, and the statement is `(K_i, A, B, D_i)`. Then
`M = B − ΣD_i = t·G`, and `t ∈ [0, N]` (N = the number of ballots) is found with a lookup table
or baby-step giant-step. Combining refuses to run if:
- the joint key isn't the sum of the trustee keys;
- a trustee's share is missing or duplicated;
- any share proof fails.

## 9. Keys

| Key | Who holds it | Where | Used for |
|---|---|---|---|
| Tier signing key (Ed25519), one per tier instance | that tier | `keys/<tier>.key` (gitignored); root-only env file on the server | board entries, confirmations, registry records, manifests (federal) |
| Tier public keys | everyone | `config/jurisdictions.json` → pinned in the SPA build | verifying all of the above |
| Trustee share `s_i` | trustee (Patrick, in the demo) | `*.share.json`, **never on a server** | key ceremony, partial decryption |
| `K_states` (HMAC) | state tiers only | state env | cross-state fingerprints |
| DB passwords | each tier | `.env` (dev), root-only env file on the server | Postgres |

`npm run keys:generate` creates any missing tier keys and writes their public keys into the config.
If a public key in the config doesn't match an existing key file, it stops without writing
anything. Key files are JSON (`vs-tier-key/v1`). A service can instead read its key from
`TIER_SIGNING_KEY_<ID>`.

**Every tier signature is domain-separated:** Ed25519 over `lp(tag) ‖ payload`. A signature made for
one purpose can never be replayed as another.

| Tag | Signs |
|---|---|
| `vs/sig/board-entry/v1` | `entry_hash` (§13.2) |
| `vs/sig/confirmation/v1` | `JCS(confirmation)` (§10.3) |
| `vs/sig/manifest/v1` | `JCS(manifest)` (§7) |
| `vs/sig/request/v1` | tier-to-tier requests: `lp(method) ‖ lp(path) ‖ lp(sender) ‖ lp(audience) ‖ u64(timestampMs) ‖ SHA-256(body)` |

Tier-to-tier requests carry their signature in the `x-vs-tier`, `x-vs-timestamp` and
`x-vs-signature` headers. Receivers keep a replay cache. A request that has a body but no raw body
bytes to verify is refused (401).

## 10. Casting a vote

### 10.1 Aliases and the roster
When the election opens, the county gives each eligible voter a random 128-bit **alias** for that
election. Only the county's database links an alias to a voter. The county publishes a signed
**roster**: each alias with the public keys of its active passkeys. State and federal store it, so
each can verify voter signatures **on its own**. Roster changes (a new passkey, a revocation) are
signed roster entries too.

The state checks that the number of aliases in a county's roster is no more than the number of
active registered voters it holds for that county (Should; THREAT_MODEL S14).

### 10.2 What the passkey signs
`challenge = SHA-256("vs/cast/v1" ‖ electionId ‖ alias ‖ seq ‖ tc)`

The browser calls `navigator.credentials.get` with this challenge. The resulting assertion **is the
voter's signature on this exact ballot**. The challenge comes from the ballot itself, so all three
tiers can check the same assertion without a server-issued nonce. Replays are stopped by the
uniqueness rules in §10.3. `seq` starts at 1 and goes up by 1 with each re-vote.

The cast request (identical for all three tiers) is
`{electionId, countyId, alias, seq, ballot, tc, webauthn: {credentialId, authenticatorData, clientDataJSON, signature}}`.

### 10.3 Intake: identical code at every tier
`packages/server-core/intake` is **one shared module**, so the tiers can't drift apart in how they
judge a ballot. Steps, in order:

1. The election is OPEN at this tier and inside the manifest window.
2. `countyId` is in this tier's scope.
3. `alias` is in the roster for `countyId`, and `credentialId` is one of its **active** passkeys.
4. Recompute `tc` from `ballot`, and the challenge from §10.2, then verify the WebAuthn assertion:
   origin, RP ID hash, UP+UV flags, and the signature against the stored public key.
5. Check that the ballot style exactly matches the manifest's style for the county, and that every
   0-or-1 and contest proof verifies.
6. Replay and order rules:
   - Same `(alias, seq, tc)` already stored → return the **stored confirmation** (idempotent, so retries are safe).
   - Same `(alias, seq)` with a **different** `tc` → reject 409 and raise an **equivocation alert**.
   - `tc` already spoiled → reject.
   - `seq ≠ last_seq(alias) + 1` → reject 409 `out_of_order`.
7. One transaction:
   - insert the ballot (the `ballots` row keeps the **cast request word for word**, assertion
     included, plus columns extracted from it);
   - append a board entry;
   - update the sealed totals (add the new ballot and subtract the one it supersedes, §11.1);
   - update the counters.
8. Return the **signed confirmation**:
   `{confirmation: {tier, electionId, countyId, alias, seq, tc, boardSeq, receivedAt}, signature}`.
   The signature is over `lp("vs/sig/confirmation/v1") ‖ JCS(confirmation)` (§9).

### 10.4 The confirmation screen
The browser sends the cast request to its county, its state and federal **in parallel**. For each
reply it checks the signature against that tier's **pinned** key, and that the reply's `tc` equals
the `tc` it computed itself. The screen updates line by line:

```
County Vote  - Confirmed          ✓  (Pine County, board #1042)
State Vote   - Confirmed          ✓  (State of Aurora, board #2210)
Federal Vote - Retrying…          ⟳
```

- **Confirmed:** the signature is valid and the `tc` matches.
- **Retrying…:** no answer, or a 5xx. The browser retries with backoff while the tab is open.
- **Mismatch:** the reply has a different `tc`, or the signature is bad. Shown in red, and reported
  to the other two tiers' alert endpoint.
- "**Your vote has been confirmed across all 3 databases.**" appears **only** when all three lines are Confirmed.
- The voter can download the receipt: `tc` plus the three signed confirmations.
- Re-voting is allowed only after the previous ballot is confirmed at all three tiers.

### 10.5 Check my vote
Until polls close, `/check` asks each of the three tiers for `GET /ballots/:tc` and shows the same
three-line status. It works from the receipt, so it doesn't need a login.

### 10.6 Re-voting
Re-voting goes through the same three-way flow with `seq + 1`, and the tally counts the **last
ballot per alias**. It lets a voter override a coerced or stolen-credential ballot. In-person
override is Could (§18).

## 11. Sealed running totals and the reconciler

### 11.1 Running totals
Each tier keeps sealed totals for every county in its scope: `totals(county, contest, option) = (ΣA, ΣB)` over the **active**
ballots (the highest `seq` per alias). When a re-vote arrives, it adds the new ballot's ciphertexts
and subtracts the old ones, in the same transaction as the insert. Point addition gives the same
result in any order, and ristretto encodings are canonical, so **two tiers holding the same active
ballots have byte-identical totals**. They can be compared without unsealing anything.

Public and live, per county per tier: the **ballot count** (aliases with at least one active
ballot) and the number of cast submissions. Per-candidate totals stay sealed.

### 11.2 Reconciler
Every tier runs the reconciler for every county in its scope. It compares itself with the other two
tiers that hold that county, as two separate pairs.

`GET /reconcile?election=E&county=X` returns this snapshot:

`{tier, electionId, countyId, ballotCount, submissionCount, activeSetHash, submissionSetHash, totalsHash, asOf}`

- `submissionSetHash` covers every stored ballot, including superseded ones. `activeSetHash` covers
  the active ballots only.
- Both set hashes cover the `(alias, seq, tc)` triples, sorted by alias bytes and then `seq` (in
  TypeScript, never by a database collation), and each has its own domain tag.
- `totalsHash = SHA-256(lp("vs/reconcile/totals/v1") ‖ JCS(totals))`.
- An unknown election or an empty county gives a valid zero snapshot, so two empty tiers match.

Comparison uses the five digest fields only, because `tier` and `asOf` legitimately differ.

**The loop** runs every 10 s (`RECONCILE_INTERVAL_MS`). When a pair's snapshots differ, the tier
fetches the peer's `GET /reconcile/tcs` list and diffs it, keyed by `(alias, seq)`. The diff can
find a missing ballot, an extra ballot, or a conflicting ballot (same `(alias, seq)`, different `tc`).
A difference that isn't visible in the ballot lists is still recorded:
- `totals_mismatch`: the ballot sets match but the totals don't;
- `snapshot_mismatch`: neither the ballot lists nor the totals explain the difference.

**The grace period** (30 s, `RECONCILE_GRACE_MS`) applies to each diff item separately, timed on the
reconciler's own clock and never on a peer-supplied timestamp. A dishonest peer therefore can't
postpone an alert by claiming its ballots are fresh. An item that disappears from the diff (a
ballot in flight) never alerts. Worst-case detection is about grace + 2 × interval ≈ **50 s**.

**Alerts** are board entries at the observing tier, one per `(observer, peer, problem)`, and are
never resolved automatically.
- A ballot item is identified by its content.
- Totals and snapshot mismatches are identified by their kind for as long as the pair stays out of
  sync. A tampered total is recorded once, not again after every new vote, and is recorded again
  only after the pair has matched in between.
- At most 100 individual difference alerts are recorded per pair and mismatch episode, ordered
  extra, then conflicting, then missing. Ballots this tier really holds come first, so a peer
  inventing "missing" ballots can't push them out. Beyond the cap, one `diff_overflow` alert is
  recorded.
- A failed alert write is reported and retried on the next run. It doesn't stop other items.

**Unreachable peers.** A timeout or error is first a status (`GET /reconcile/status`), and it
clears the pair's pending items, so a returning peer gets a full grace period (THREAT_MODEL S05).
The outage becomes a `peer_unreachable` alert after 5 minutes (`RECONCILE_UNREACHABLE_MS`), or after
one grace period of invalid responses (an honest peer never sends those). An outage ends only after
a full grace period of successful comparisons. A peer that fails now and then to keep resetting its
discrepancies' timers therefore gets reported anyway.

**Peer responses are bounded:**
- redirects are not followed;
- bodies are limited to 16 MiB;
- a `tc` list holds at most 100,000 entries, unique by `(alias, seq)` and by `tc`.

Our own rows are checked with the same schema. A row no wire message could carry (for example, one
written after a superuser dropped a CHECK) is reported and left out of the diff.

Known limits:
- Episode state lives in memory, so after a restart an ongoing problem can be recorded once more.
  Alert dedup keys still collapse identical bodies.
- A tier learns which elections exist only from its own `election_state` and `ballots`. Phase 3
  must therefore write `election_state` at every tier when the manifest is published.

The public dashboard shows all three tiers' numbers side by side, with alerts.

### 11.3 Catch-up (Should)
Each tier's `ballots` row is the accepted cast request word for word, WebAuthn assertion included. If
the diff shows tier X is missing a ballot that tier Y holds, Y forwards the original request to
X's normal cast endpoint. X runs the full intake (§10.3), so forwarding confers **no extra trust**.
A *different* ballot for the same `(alias, seq)` is never fixed automatically; it is an alert for
people to look into.

## 12. Tally

1. After CLOSED, the final reconciliation must show every county's `totalsHash` identical at all
   three tiers. If not, tallying is blocked and the dashboard shows why.
2. Each trustee downloads the agreed per-county totals, then computes and uploads decryption shares with proofs (§8.6).
3. Each tier verifies **every** share proof itself, combines them, and publishes per-county
   results. State totals are the sum of the state's counties, and the federal total is the sum of
   all counties.
4. **CERTIFIED** when all three tiers' published results are identical. The results page shows
   county, state and federal results side by side.
5. The independent verifier (`tools/verifier`, Should) rebuilds everything from the public boards
   alone and checks it: every ballot signature and proof, the totals, and the decryption proofs.

## 13. Storage

### 13.1 Roles per database
Each `vote_*` database has two login roles:

- `vote_<x>_owner` owns the database and its schema, and runs migrations;
- `vote_<x>_app` is used at runtime.

Every app role is a member of one cluster-wide `NOLOGIN` group role, `vote_app`, so migrations grant
privileges to a single name in every database. Only the database's own two roles may connect to it.

Grants to `vote_app`:

| Table | Privileges |
|---|---|
| `board_entries`, `ballots`, `tier_info` | `SELECT, INSERT` |
| `board_head` | `SELECT, UPDATE` |
| `totals`, `counters`, `election_state` | `SELECT, INSERT, UPDATE` |
| `alerts` | `SELECT, INSERT`, and `UPDATE` on the `status` and `updated_at` columns only |

Phase 2 adds `applications` and `sessions`.

**Append-only.** `BEFORE UPDATE OR DELETE` row triggers and a `BEFORE TRUNCATE` statement trigger
on `ballots` and `board_entries` raise SQLSTATE `VS001`. The app role has no privilege to drop or
disable them, so a compromised app can't rewrite history. The triggers also fire for the owner
role. However, the owner owns the tables and could disable them, so the owner credential is used
only for migrations. A database superuser can also disable triggers. Both cases are the "insider
edits SQL" attack (THREAT_MODEL S03), and it is **detected**, not prevented: `verifyChain`
recomputes every hash and signature from the stored rows.

`tier_info` binds a database to one tier. The first service to start claims it, and a different
tier pointed at the same database later refuses to start.

### 13.2 Board entries (hash chain)
Table `board_entries(seq, prev_hash, entry_type, body jsonb, entry_hash, sig, created_at)`:

- `entry_hash = SHA-256(lp("vs/board/v1") ‖ prev_hash ‖ u64(seq) ‖ lp(entry_type) ‖ lp(JCS(body)))`;
- `sig = Ed25519(tier key, lp("vs/sig/board-entry/v1") ‖ entry_hash)` (§9);
- `prev_hash` of the first entry is 32 zero bytes.

**Appends are serialized.** A single-row `board_head` table holds the latest `(seq, entry_hash)`.
Each append locks it (`SELECT … FOR UPDATE`) inside the caller's transaction, so the entry commits
atomically with what it records, and concurrent appends queue instead of forking the chain. A
database trigger also refuses any row that doesn't extend the chain (SQLSTATE `VS002`), even if the
application's lock were bypassed.

Entry types: `manifest`, `state_change`, `roster_entry`, `credential_enroll`, `credential_revoke`,
`ballot_cast`, `ballot_spoiled`, `alert`, `decryption_share` and `result`. Each body is validated
against its type's schema before it is appended.

A `ballot_cast` entry's body is `{electionId, alias, seq, tc, countyId}`. The ballot itself lives in
`ballots`, and `tc` is its hash, so the chain still commits to it without storing every ballot
twice. The board holds **no PII**: aliases appear, names don't. `GET /board?after=<seq>` and
`GET /board/head` are public.
Countersigned checkpoints between tiers are Could (§18). The three-way ballot comparison already
covers ballot custody.

### 13.3 Migrations
An advisory-locked runner applies `NNNN_name.sql` files from an ordered list of directories:
1. the common set in `packages/server-core/migrations` (0001–0099);
2. then the tier type's own directory, `services/<type>/migrations`: county 0100–0199, state
   0200–0299, federal 0300–0399.

`schema_migrations` stores each file's SHA-256, so editing a migration after it has run is refused
instead of silently drifting.

## 14. API sketch

Paths are relative to the tier prefix (§3). Unless marked otherwise, endpoints require a voter
session (V), a registrar or admin session (R), or a valid tier signature (T). The rest are public.

| Tier | Method + path | Auth | Purpose |
|---|---|---|---|
| county | `POST /applications` | – | apply to register |
| county | `GET /registrar/queue`, `POST /registrar/applications/:id/{approve,reject}` | R | registrar review |
| county | `POST /passkeys/register/{options,verify}` | enrollment code or V | enroll a passkey |
| county | `POST /login/{options,verify}` | – | passkey login → session |
| county | `GET /me/ballot` | V | alias, next `seq`, ballot style, manifest |
| state | `POST /dmv/verify` | T (county) | DMV match |
| state | `POST /registry` | T (county) | submit an approved registration |
| federal | `POST /fingerprints` | T (state) | cross-state duplicate check |
| all | `POST /ballots` | ballot signature | cast (§10.3) |
| all | `POST /ballots/spoiled` | – | post an audited ballot |
| all | `GET /ballots/:tc` | – | Check my vote |
| all | `GET /reconcile?election=&county=`, `GET /reconcile/tcs?election=&county=` | – | reconciler (built, §11.2) |
| all | `POST /alerts/mismatch` | evidence: the bad signed confirmation | browser-reported mismatch (§10.4), rate-limited |
| all | `GET /health` | – | tier id and kind, database status, board seq; 503 if the database is down (built) |
| all | `GET /board?after=&limit=`, `GET /board/head` | – | public board (built). Unknown query parameters are rejected with 400 |
| all | `GET /reconcile/status`, `GET /alerts` | – | per-pair reconciler status and recorded alerts (built) |
| all | `GET /counts`, `GET /results` | – | public data |
| all | `POST /roster` | T (county) | roster entries |
| federal | `POST /elections`, `POST /elections/:id/trustees`, `POST /elections/:id/{open,close}` | R | lifecycle |
| all | `POST /elections/:id/shares` | trustee proof | decryption shares |

## 15. Website (Vite + React SPA)

| Page | Who | Notes |
|---|---|---|
| `/register` | voter | apply, see status |
| `/enroll` | voter | enrollment code → passkey |
| `/vote` | voter | ballot → tracking code → Cast or Audit → **3-line confirmation** |
| `/check` | anyone with a receipt | 3-line status from `tc` |
| `/audit` | voter | shows the audited ballot's selections (§8.5) |
| `/registrar` | registrar | queue, approve, enrollment codes, (Should) recovery |
| `/admin` | election admin | lifecycle, key ceremony status, tally |
| `/dashboard` | public | live ballot counts per county **at all 3 tiers side by side**, sealed-total match ✓/✗, alerts |
| `/results` | public | county / state / federal results side by side |
| `/outbox` | dev | simulated email: vote notices, enrollment letters (Should) |

## 16. Repo layout (npm workspaces)

```
config/jurisdictions.json        states, counties, contests, ports, origins, tier public keys, demo election
packages/crypto/                 pure TS, no I/O, browser + Node; tsconfig forbids Buffer/TextEncoder/WebCrypto
  src/ledger/                    JCS, hashes, tagged Ed25519, board chain, tracking code, reconcile hashes
  src/ballot/                    ElGamal, proofs, ballot encrypt/verify/audit, tally and decryption
packages/shared/                 zod schemas: config, API bodies, manifest, ballot, confirmation, board
                                 entries, alerts, reconcile; Node-only helpers under @vs/shared/node
packages/server-core/            Fastify app, env config, pg pool, migrations (+ common SQL), board store,
                                 tier identity/binding, tier request signing, reconciler; later intake,
                                 catch-up, WebAuthn helpers
services/county/ services/state/ services/federal/   entry points + per-type migrations
services/launcher/               starts every tier instance in config (dev); only it reads .env
web/                             the SPA (Phase 1: placeholder page)
db/                              plan.ts + bootstrap.ts: emit bootstrap SQL (roles, databases, grants)
tools/keys/                      keys:generate
tools/test-harness/              npm test: embedded throwaway Postgres + every workspace's tests
tools/trustee/                   keygen, decryption shares (keys stay off-server)
tools/verifier/                  independent verifier (packages/crypto only)
tools/simulator/                 fake identities, voters, turnout, attacks, scorecard
tools/virtual-authenticator/     software WebAuthn authenticator
docs/                            this file, THREAT_MODEL.md, REFERENCES.md
```

The server plumbing (pool, transactions, advisory-locked migration runner, zod env loading, test
runner and Prettier setup) is adapted from the author's earlier Node + Postgres project.

## 17. Dev environment and database-host guardrails

The database host also runs **other live production services**, and its Postgres only listens on
localhost. Host-specific details stay in a gitignored local file, never in this public repo.

- **Bootstrap.** `npm run db:bootstrap-sql` writes two files, both gitignored:
  - `db/bootstrap.local.sql`;
  - `.env.bootstrap`, holding the generated passwords.

  Patrick runs the SQL once on the host as the postgres superuser
  (`psql -X -v ON_ERROR_STOP=1 -f …`). It creates the 6 demo databases, the 3 test databases
  (`vote_test_county`, `vote_test_state`, `vote_test_federal`), the `vote_app` group role and two
  login roles per database:
  - `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`;
  - app roles get `CONNECTION LIMIT 4` and owner roles 2;
  - `ALTER ROLE … SET statement_timeout = '5s'`, plus `idle_in_transaction_session_timeout = '60s'`
    for app roles, so a stuck transaction can't hold the board lock;
  - databases are created from `template0` with UTF-8 and C collation;
  - `REVOKE ALL ON DATABASE vote_* FROM PUBLIC`, then only the database's own two roles may connect.

  The SQL holds only SCRAM-SHA-256 verifiers, never plaintext passwords. It creates only `vote_*`
  objects and stops at the first error. **Production databases and roles are not touched.**
- **Known exposure on a shared cluster.** The bootstrap leaves other databases alone. So a `vote_*`
  role can still connect to any database on the cluster that keeps the default `PUBLIC` `CONNECT`
  (including `postgres` and `template1`), and use `TEMP` there. On clusters upgraded from before
  PostgreSQL 15 it can also `CREATE` in their `public` schema. The fix belongs on the host, in
  `pg_hba.conf`:
  - allow each `vote_*` role only its own database;
  - end with a line such as `host all +vote_app reject` (plus the owner roles).

  That change touches production, so it needs Patrick's approval.
- **Services never read `.env`.** The launcher (`npm run dev`) reads it and gives each tier
  instance only its own two database URLs. `HOST` must be a loopback address.
- **Dev connection:** an SSH tunnel, `ssh -N -L 15432:127.0.0.1:5432 <db-host>`. Pools use `max: 3`.
- **Bandwidth:** one demo ballot (11 options with proofs, plus the assertion) is about 6–7 KB,
  written once per tier, so about 20 KB per vote. The dev machine's uplink is slow, so demo and
  test runs go over the tunnel, but large simulator runs execute **on the database host** with a
  rate cap, at quiet hours.
- **Backups:** the `vote_*` databases are left out of the host's nightly backups (dummy data).
- **Public deployment** (tunnel hostnames, service units): every production change needs Patrick's
  explicit approval first.

## 18. Build order

Solo project; Patrick manages the timeline. Build in this order, so the walkthrough works even if the Could items never happen.

**Must (the walkthrough depends on it)**
1. Workspace skeleton, config, key generation, bootstrap SQL, server-core, launcher, migrations, health checks. **Done (Phase 1)**, including the signed board and the reconciler from item 6.
2. `packages/crypto`: ElGamal, both proofs, tracking code, decryption shares, PoK, tests (§19). **Done (Phase 1).**
3. Registration: DMV seed, apply → approve → state registry → federal fingerprints; enrollment code; passkeys (voter and registrar).
4. Election lifecycle and manifest, trustee keygen CLI.
5. Voting: roster, shared intake, **three-way cast, the 3-line confirmation screen**, Check my vote, Benaloh audit.
6. Sealed running totals, reconciler and alerts, dashboard.
7. Tally: trustee decryption CLI, results at all three tiers, certification check.
8. Simulator (≈200 voters) plus the attack scenarios marked Must in THREAT_MODEL, and the scorecard report.

**Should**
- Re-voting.
- Catch-up forwarder.
- Vote notices (outbox).
- Passkey recovery.
- Roster-size check.
- Independent verifier CLI.
- The remaining attack scenarios.
- Public deployment: website on Cloudflare Pages, tier servers behind the Cloudflare Tunnel (§3, §17).
  The walkthrough can be recorded on localhost if this isn't ready.

**Could**
- In-person override.
- k-of-n DKG.
- Countersigned checkpoints.
- Recovery anomaly alerts.
- Coercion-resistance research notes (JCJ [R8]).

## 19. Testing

`npm test` runs every workspace's tests with `node --test`. Phase 1 has 407 tests; one is skipped on
Windows (the POSIX key-file permission check).

- **Crypto:**
  - encrypt/decrypt round trip, and every proof verifies;
  - flipping any byte of any proof, ciphertext or challenge input is rejected;
  - a ballot encrypting 2 for one option, or two selections in a contest, fails;
  - homomorphic sums equal plaintext sums, and shuffled ballot order gives byte-identical totals;
  - a rogue trustee key without a valid PoK is rejected;
  - **known-answer vectors** fix the byte layouts. Vectors computed by an independent reference
    implementation cover JCS, `entry_hash`, tagged signatures, the tracking code, the reconcile
    hashes and the Fiat–Shamir transcript. Every challenge is recomputed from its full transcript
    input;
  - **forgery tests:** the weak Fiat–Shamir 0-or-1 forgery, a decryption share with `D` left out of
    the transcript, a share proven with the wrong secret, identity-point keys and non-canonical
    Ed25519 keys are all rejected. A mutation run on the review copy confirmed that each guard is
    exercised by at least one test.
- **Services** (integration): `npm test` starts an **embedded throwaway PostgreSQL 18** on a free
  local port, applies the real bootstrap plan, and removes it afterwards. The host's `vote_test_*`
  databases exist, but local tests don't need the tunnel. Coverage:
  - the intake rules in §10.3 one by one (Phase 3);
  - UPDATE, DELETE, TRUNCATE and `DISABLE TRIGGER` are refused for the app role (no privilege,
    42501). For the owner role, UPDATE, DELETE and TRUNCATE are refused by the triggers (VS001);
  - a role can't connect to another `vote_*` database;
  - hash-chain verification catches an entry edited by a superuser with triggers disabled;
  - the reconciler finds missing, extra and conflicting ballots and tampered totals. It also handles
    lying, flapping and unreachable peers;
  - a dropped database connection doesn't crash the process;
  - the launcher starts all six tiers, which answer `/health`, and stops them cleanly;
  - a repo-hygiene test fails if tracked files contain host details, IP or e-mail addresses, private
    keys or `/etc` paths.
- **End to end:**
  - the simulator casts about 200 ballots across all counties;
  - county, state and federal results equal each other **and** the simulator's ground truth;
  - all attack scenarios produce their expected outcome; `npm run scorecard` exits non-zero on any regression.
- **Manual:**
  - real passkeys on a phone and a laptop, including QR cross-device sign-in;
  - the 3-line screen with one tier stopped (Retrying… until it's restarted).
