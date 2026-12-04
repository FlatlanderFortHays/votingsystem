# VotingSystem: threat model and scorecard

Status, 2026-12-01: written in Phase 0. S10 and S11 are covered by Phase 2 tests, and S15 and
S20–S22 (the election lifecycle and key ceremony) by Phase 3 tests. The other scenarios wait for
voting and the simulator. Updated for the 2026-12-01 redesign (DESIGN status line): four named
trustees, the per-election voting passkey, the alias link deleted at close, and the cheating flags
(S23–S25, R-15, R-16). Phase 4a (2026-12-01) added the local simulator, whose Randomize election
runs the S21 and S22 checks before it opens anything. The hosting phase (2026-12-02) put the full
demo on the public site with open test controls, which added adversary A9, scenarios S26–S31 and
residual risks R-17 to R-20. The site restructure (2026-12-02) added the automatic simulated
registrar and the "already registered" hand-off to sign-in: scenario S32 and residual risk R-21.
Phase 4b (2026-12-03) built voting: S04–S09 and S24 are now tested (the browser side of S05
included), S13 partly (the re-vote override; vote notices are not built), and S03's tracking-code
recompute is implemented. It added scenarios S33–S39 and residual risks R-22 to R-24.
Phase 5a (2026-12-03) made registration per year (it expires every January 1st; re-registering
renews the same account), added the federal-signed "Start next year" record, free election and team
names in a version 2 manifest, the simulated DMV check-in and "Lost your passkey?" through the
simulated registrar. It added scenarios S40–S44 and residual risks R-25 and R-26, and updated S10,
S11, S32, R-17, R-21, R-22 and R-24.
This document defines what "more secure than mail-in
voting" means for this project, and how the simulator checks it. Design details are in [DESIGN.md](DESIGN.md),
and sources ([R#]) are in [REFERENCES.md](REFERENCES.md).

## 1. The claim, and what we don't claim

The design is a **digital mail-in ballot**, meant to replace postal mail-in voting, so mail-in is
the baseline throughout.

**Claim:** on each row of the scorecard (§4) marked *Yes*, this design gives a stronger guarantee
than postal mail-in voting, and the simulator shows it by running the listed attacks.

**Anonymity claim:** no single office, and no group of government offices, can learn how anyone
voted, and once polls close no table links a ballot to a voter. The county knows only *that* a
voter took part, as a poll book does today. Timestamps that outlive close can still let an insider
match a voter to their alias, and so to their encrypted ballot, when few people act at once (R-24);
how they voted stays secret.

**Not claimed:**
- that this design is safe for real elections (see [R1][R12], and the deployed systems analysed in [R10][R11][R17][R23]);
- that it matches in-person voting (out of scope; in-person use is future work);
- that it resists denial of service better than mail-in (§6, R-4);
- that it resists coercion better than mail-in (§6, R-2);
- that the demo shows any real separation of power. In test mode one machine holds every key (§6, R-11);
- that the open public demo keeps what visitors enter private: anyone can become a registrar there (§6, R-18);
- that the demo checks identity at registration: a simulated registrar approves every application from the website automatically (§6, R-21).

## 2. Security goals

| Goal | Meaning here |
|---|---|
| G1 Eligibility | Only registered, identity-checked voters can cast a ballot; since Phase 5a, only voters registered for the election's year. |
| G2 One voter, one vote | At most one ballot per voter is counted (the last one, if they re-vote). |
| G3 Ballot secrecy | No single office, and no group of government offices, can learn how a voter voted; only per-county totals are ever decrypted, and after close no table links a ballot to a voter. |
| G4 Cast as intended | The encrypted ballot holds what the voter chose (Benaloh audit). |
| G5 Recorded as cast | The ballot each database stored is exactly the one the voter cast (tracking code plus 3 signed confirmations). |
| G6 Counted as recorded | Anyone can check that the results come from the stored ballots (public totals plus decryption proofs). |
| G7 Custody across tiers | County, state and federal hold the same ballots, and any difference is detected. |
| G8 PII privacy | Federal never sees identities, and the public board has none. Since Phase 5a federal also can't link one person's registrations across years (S43). |
| G9 Availability | Voters can vote and confirm while the system is up. This is a weak spot, documented rather than solved. |

## 3. Adversaries and trust assumptions

| Id | Adversary | Can |
|---|---|---|
| A1 | Network attacker | Observe and tamper with traffic, replay requests. |
| A2 | Malicious voter | Send malformed ballots, double-vote, register twice. |
| A3 | Malware on the voter's device | Change what's encrypted, show false screens. |
| A4 | One dishonest tier: a county, state or federal insider, **including a DB superuser** | Insert, drop or edit its own rows, sign whatever it likes with its own key, refuse service. |
| A5 | Coercer or vote buyer | Watch the voter vote, demand proof. |
| A6 | Credential thief | Use a stolen passkey, for example through a taken-over synced account. |
| A7 | Rogue trustee | Pick a malicious key share, publish a false decryption share. |
| A8 | DoS attacker | Flood or take down a tier. |
| A9 | Anonymous visitor of the open public demo (2026-12-02) | Use every page and every test control of the hosted demo with no password: start simulator jobs, become a registrar of any county (and so read its applications) or the federal election admin, send any HTTP request to the API origin, and rotate addresses within its IPv6 /56 or /48. Can't reach the loopback ports behind the front proxy. |

**Trust assumptions:**
- At least **two of the three tiers** holding a county's ballots are honest at any time. With one
  honest tier, a problem is still **detected**, but nobody can tell which side is right without the
  voters' receipts.
- At least **one of the four trustees** is honest (n-of-n, for secrecy). Two of them are the rival
  teams' observers, who have no reason to cooperate (DESIGN §8.2).
- The voter's authenticator (phone or security key) isn't compromised.
- The cryptographic primitives (ristretto255, SHA-2, Ed25519, ECDSA P-256) are sound.

## 4. Scorecard: mail-in vs this design

The mail-in baseline is described qualitatively. Back each baseline sentence with a source
before it goes into the final report.

| # | Area | Mail-in baseline | This design | Scenarios | Better? |
|---|---|---|---|---|---|
| 1 | Who is voting | Envelope signature matched by staff: subjective, and varies between jurisdictions | Passkey (UV required) enrolled after an ID check; **each ballot is signed by it** | S08, S13 | **Yes** |
| 2 | Ballot in transit | Ballots can be stolen, intercepted or lost in the mail; absentee ballots are called the largest source of potential fraud [R22] | Nothing physical in transit; signed, replay-proof submission; a vote notice and re-voting override a thief | S07, S08, S13 | **Yes** |
| 3 | Voter can verify | At best, "ballot received" tracking | Tracking code, **3 signed confirmations at cast time**, Check my vote, a public board | S02, S04, S05 | **Yes** |
| 4 | Secrecy | Staff hold the voter's name (outer envelope) and marked ballot together until they separate them; secrecy rests on procedure | Ballot encrypted on the voter's device, so nobody ever holds a name next to a readable vote; key split across four trustees, two of them the rival teams' observers (n-of-n); only totals decrypted; the alias link is deleted at close | crypto tests, S15, S16, S21, S22, S24, S25 | **Yes** |
| 5 | Custody between offices | Procedure and chain-of-custody forms | **Every ballot held by 3 independent databases**; continuous comparison; append-only, signed boards | S01, S02, S03, S04 | **Yes** |
| 6 | Double voting | Manual roll cross-checks, often after the fact | Proofs stop overvotes; `(alias, seq)` rules; in-state dedup plus a federal cross-state fingerprint match | S06, S09, S10, S11 | **Yes** |
| 7 | Coercion / vote buying | Voted at home, so a coercer can watch | Re-vote until close, and the receipt doesn't reveal the vote. A coercer who holds the credential until close still wins | S13 | **≈ Equal** |
| 8 | Attacks at scale | Physical fraud scales poorly | One exploit could reach many ballots. Signatures, three witnesses and public verifiability make mass forgery **detectable** | S01, S06, S14 | **Measured** |
| 9 | Voter's device | n/a (paper) | A lying device is caught by Benaloh audits with probability `1 − (1−p)^k` (§5.1) | S12 | **Measured** |
| 10 | Server compromise / outage | Distributed and physical; no single point of DoS | No server can read or forge ballots; **an outage blocks full confirmation** | S01–S05, S19 | **Partly** (R-4) |

## 5. Attack scenarios (simulator)

Each scenario has an expected outcome. `npm run scorecard` runs them all and fails if any outcome
regresses. **Must** scenarios are needed for the walkthrough (DESIGN §18).

| Id | Pri | Attack | Expected outcome | Caught by | Pass when |
|---|---|---|---|---|---|
| S01 | Must | A tier inserts a ballot with no valid passkey signature (DB superuser) | **Detected**, tally blocked | reconciler (extra at one tier), verifier | alert names the county and `tc` within about 50 s (30 s grace + 2 × 10 s interval, DESIGN §11.2); certification refused |
| S02 | Must | A tier confirms a ballot, then deletes it (trigger disabled) | **Detected** | reconciler; the voter's receipt holds that tier's signed confirmation | alert within about 50 s; Check my vote shows the tier as missing |
| S03 | Must | Insider edits a stored ballot's ciphertext in SQL | **Detected** | the `tc` recomputed from the stored request (built in Phase 4b): before a re-vote subtracts it, in Check my vote and the alias lookup, which refuse to serve it, and in the reconciler's sweep of its own rows (DESIGN §10.3, §11.2); reconciler hash mismatch; board chain check | a `stored_ballot_invalid` alert names the `tc`; chain verification fails at that tier. Tested (the recompute): server stored-ballot tests |
| S04 | Must | A tier returns a confirmation with a different `tc` | **Detected at cast time** | browser check against the tier's pinned key and its own `tc` (DESIGN §10.4); a provable report to the tiers that confirmed records a `confirmation_mismatch` alert | that line shows red Mismatch; no "confirmed across all 3". Tested: voting-client cast tests (a wrong `tc`, a bad signature, a malformed answer), voting e2e 11 (mismatch reports) |
| S05 | Must | One tier is down during casting | **No loss** | browser retry with the same bytes; the client re-sends a ballot one tier missed (S39); the tier-to-tier catch-up (Should) is not built | Retrying… until restart, then all 3 Confirmed; counts match; no ballot alert (a returning tier gets a full grace period), but an outage over 5 min is recorded as `peer_unreachable`. Tested (the browser side): voting-client cast retry tests (503 twice, then confirmed with the same bytes), voting e2e 12 (federal down while a voting key is made: 503 `roster_not_stored`, then the push loop stores it). A tier stopped during a real cast is still a manual check |
| S06 | Must | Malformed ballot: 2 for one option, or two selections in a contest | **Blocked** at all 3 | 0-or-1 and contest proofs | 400 from every tier; counts unchanged. Tested: voting e2e 8 (a bad proof and a wrong style refused identically at all three), intake tests, crypto proof tests |
| S07 | Must | Replay of an accepted cast request | **No effect** | idempotent intake | same confirmation returned, byte for byte; count unchanged. Tested: voting e2e 5, intake tests |
| S08 | Must | Cast request re-pointed at another county, election or alias | **Blocked** | the passkey challenge binds election, alias, seq and `tc`; the proofs bind county and alias; the roster binds the key to one alias | refused at every tier, with the same code wherever the tier holds the county (`not_in_roster`, `credential_not_active`, `assertion_invalid` or `proof_invalid`, depending on what was changed; a tier that doesn't hold the county answers `county_not_in_scope`). Tested: voting e2e 8 |
| S09 | Must | Voter submits a second ballot with the same `seq` | **Blocked** + alert | `(alias, seq)` rule | 409 `equivocation` plus one equivocation alert per tier; first ballot stands. Tested: voting e2e 6, intake and concurrency tests |
| S10 | Must | Same person registers in two states (Aurora and Borealis in the test fixture) | **Detected** | federal fingerprint match, per registration year since Phase 5a (the year is in the HMAC input and the match key) | both registrations of that year `pending_review` (`cross_state_match`); the first county's unused enrollment code is superseded; only a voter `registered` for the election's year gets an alias. Tested: e2e 5, federal and state tests, the year e2e (a cross-state duplicate within a year still caught) |
| S11 | Must | Same person registers twice in one state in one year | **Blocked** | state dedup, per year since Phase 5a | second application rejected (`already_registered`, same licence in the same year). Same name and birth date with a different licence in the same year is held as `pending_review` instead. The same licence in a later year is a renewal, not a duplicate (DESIGN §5). Tested: e2e 3 and 4, state registry and registry-year tests |
| S12 | Must | Device malware flips selections; voters audit with probability p | **Detected** at the expected rate | Benaloh audit | measured detection rate within the confidence interval of `1 − (1−p)^k` |
| S13 | Should | A stolen passkey casts a ballot | **Detected + overridden** | vote notice (not built), re-vote | final tally has the real voter's choice; notice sent. Tested in part: the re-vote supersedes the earlier ballot at all three tiers and the totals hold only the active ballots (voting e2e 10) |
| S14 | Must (Phase 5) | A county pads its roster with fake aliases | **Detected** | roster size vs state registry count | alert at the state; the county is flagged on the map (DESIGN §11.4) |
| S15 | Must | Rogue trustee key with no valid proof of knowledge | **Blocked** | PoK check at upload, and again in the manifest by every tier, the browser and `trustee:check` | key rejected; ceremony can't finish. A rogue key `K' − ΣK_j` with a copied proof, the identity key, a key proven for another election or trustee, and a manifest carrying a rogue key are all refused. Tested: election e2e 5 and 6, federal election route tests, follow tests, crypto and web election tests |
| S16 | Must | Trustee publishes a false decryption share | **Blocked** | decryption proof checked at every tier | share rejected; not certified |
| S17 | Could | Mass fake recoveries in one county | **Detected** | recovery-rate anomaly | alert |
| S18 | Could | A tier rewrites its own history and re-signs the chain | Partly detected (ballot sets diverge); fully with countersigned checkpoints | reconciler; checkpoints | alert |
| S19 | – | DoS on one tier | **Not mitigated**: confirmation blocked | – | documented only (R-4) |
| S20 | Should | A forged, tampered, replayed or regressing lifecycle record or manifest (network attacker, or an impostor at federal's address) | **Blocked** | the federal key pinned in config; sequence, chain and transition rules at every state and county and in the browser | nothing past the valid prefix is applied, the refusal is logged at every pass, and `/election` marks the record not verified. Tested: election e2e 9, follow tests, crypto record tests, web election tests |
| S21 | Should | A federal admin uploads a key in a trustee's name (key substitution) | **Detected** before Open, if the trustee runs the check | `trustee:check` compares the manifest's key with the trustee's own share | `key_substituted`, exit 2. Tested: election e2e 6, trustee check tests |
| S22 | Should | A dishonest federal signs two manifests and shows trustees one and the tiers the other (equivocation) | **Detected** | `trustee:check` asks every state and county which manifest it holds; followers compare federal-signed copies | `manifest_equivocation`, exit 2; a follower logs `record_conflict` / `manifest_conflict`, but never for an unsigned copy; the simulator's New election (and Randomize) refuses to open (`manifest_refused`). Tested: trustee check tests, follow tests, simulator randomize tests |
| S23 | Must (Phase 5) | A county reports more ballots than it has registered voters (ballot stuffing) | **Detected** | ballot count vs the state's registered count, at all three tiers; extra ballots also fail S01 | the county is flagged on the map, "more votes than registered" (DESIGN §11.4) |
| S24 | Must (Phase 4b) | After polls close, an insider with full access to a county database tries to find which ballot is whose | **Blocked** through the tables; timing remains (R-24) | the alias link is deleted when the county applies CLOSED, in the same transaction that sets the voters' session and passkey-use times to the close time; ballots are signed with a per-election voting passkey that never appears in the login tables (DESIGN §10.1) | a scan after close finds no table at any tier linking a voter to an alias or voting key. Tested: voting e2e 14 (links deleted in the CLOSED apply, `VS004` before it) and 15 (the scan), the simulator voting e2e (Close voting), county close tests (the activity times) |
| S25 | Should | The government offices (federal and the states) team up to decrypt one voter's ballot | **Blocked** | federal holds one of four trustee shares; the others belong to both teams' observers and the auditor, and decryption is n-of-n | combining with fewer than all four shares is refused (crypto tests) |
| S26 | Should | A9 reads another applicant's enrollment code from the public simulator | **Blocked** | no codes in `GET /sim/status` (only a count); the simulated registrar holds a code only from an approval or from the applicant's own request; `POST /sim/my-code` releases a code only after the county itself confirms that application's status token, and is limited to 30 attempts per 10 minutes per client plus the county's own status budget (DESIGN §20) | a wrong token or another application's id gets 404, the status holds no code, and no code, token or client address appears in any log. The status token is the key: whoever holds it can collect the code and create the first passkey, so the site tells the applicant to keep the status code private until their passkey exists (DESIGN §15). Tested: simulator my-code and auto-approve tests, hosted e2e |
| S27 | Should | A9 spoofs or omits `cf-connecting-ip` to get the simulator's and peers' local rate-limit budget | **Blocked** | the front proxy refuses a request without exactly one valid header and sets exactly one itself; at the tiers any header at all means visitor, and an invalid one shares the `invalid-client-ip` bucket (DESIGN §6, §17) | no request through the proxy is ever counted as local. Tested: rate-limit tests, proxy tests, public-gate tests |
| S28 | Should | A9 smuggles a request or injects headers through the front proxy (for example a forged `x-vs-*` tier signature, a second `cf-connecting-ip`, or a conflicting `content-length` and `transfer-encoding`) | **Blocked** | Node's strict parser, bodies buffered and re-sent with an exact `content-length`, an allowlist of seven request headers (every `x-vs-*`, `cf-*` and forwarding header dropped), no upgrades or CONNECT, traversal and encoded separators refused (DESIGN §17) | raw-socket smuggling attempts are refused before any upstream sees them. Tested: proxy tests, hosted e2e |
| S29 | Should | A9 floods Randomize, grants, applications or elections, rotating addresses within a /56 or /48 | **Limited** | per-client limits plus buckets shared by all visitors (DESIGN §6), the simulator's global limits (§20), and visitor caps: at most 20 visitor elections (`sim-` ids reserved) and 1800 visitor applications per county (§14) | Randomize and Simulate registration keep their reserved room: 70 elections and 200 applications per county. A visitor can block other visitors for one window (R-17). Tested: county hosted-limits, federal election-limit and public-gate tests |
| S30 | Should | A9 fills the server's disk through the open registrar role, logins or other append-only rows | **Limited** | per-client and per-account limits (registrar codes and recoveries: 20 per 10 minutes per client and per registrar account, 200 per county for all visitors; logins 20 per minute per client), plus the storage guard: above 6 GiB of `host-data/` or under 1 GiB free, every POST gets 503 `storage_full` (DESIGN §17) | storage stays bounded; the guard can be tripped on purpose, and then writes are refused until a reset (R-20). Tested: proxy and hosted unit tests (not yet in a real hosted run) |
| S31 | Should | A9 sends slow bodies (slowloris) to hold the front proxy's upstream slots | **Limited** | a POST body is read before it takes an upstream slot, at most 64 at once and 4 per client, within 10 s (408, socket destroyed); headers within 20 s, the whole request within 30 s (DESIGN §17) | a stalled body holds no upstream slot and ends at the deadline. Tested: proxy tests |
| S32 | Should | A9 uses the register form as an "Am I registered?" lookup for someone else | **Disclosed by design: one fact** | the state's DMV check runs first and needs every detail to match the DMV record. Only then does the registry's licence check answer `already_registered`. Since Phase 5a the fact is "registered **for this year**", and the applicant's own registration view (`GET /applications/:id/registration`, status token only) also says whether a registration renewed an existing account and whether that account has a passkey: one more fact about the same person, reached only with every detail. Applies are limited (5 per 10 minutes per client, 60 per 10 minutes per county for all visitors, DESIGN §6), and every wrong guess spends the county's DMV `no_match` budget (§5) | the applicant's own status shows only `rejected` / `already_registered`. The website says "You are already registered for <year>" (before Phase 5a "It looks like you are already registered") and opens sign-in carrying only the county and the fixed `notice=already-registered` flag. No other application's id, status, code or county is ever shown. Like the public "Am I registered?" lookups many US states offer, it needs the person's details. Tested: web register-flow and routes tests, registration e2e (S11), the simulator's duplicate-identity handling |
| S33 | Should | A9 floods voting-key creation, casts, spoils, mismatch reports or Check my vote, rotating addresses within a /56 or /48 | **Limited** | per-client limits; budgets shared by all visitors that count only stored rows (voting keys, ballots, spoils, mismatch alerts); an equivocation alert recorded at most once per `(alias, seq)` per tier and counted in the cast budget; `BALLOT_SEQ_LIMIT` 20 on the hosted demo; at most 10 voting keys per alias; the storage guard (DESIGN §6, §14, §17) | storage stays bounded. Spending one tier's cast budget makes honest visitors' casts to that tier wait (the browser keeps retrying the 429), possibly long enough for a reconciler alert about a missing ballot (R-17). Tested: rate-limit tests (`VisitorBudget`), intake tests (an equivocation alert spends the budget), spoil tests (the shared spoil budget), voting-key and mismatch tests (per-client limits) |
| S34 | Should | A9 reports a false mismatch to get an honest tier accused | **Blocked** | a tier records a `confirmation_mismatch` alert only for evidence validly signed by another of the county's tiers, about the same election, county, alias and `seq` as the claim, naming another `tc` than the one this tier holds for that ballot (DESIGN §10.4) | a genuine confirmation of another ballot gets 409 `not_verifiable`, a forged one 400 `evidence_invalid`, and nothing is recorded. A voter whose key signed two ballots and sent them to different tiers can still cause such an alert, so it records a disagreement between two tiers, not proof that the accused tier lied. Tested: mismatch tests, voting e2e 11 |
| S35 | Should | A dishonest county replaces a voter's voting key and re-votes under the voter's alias | **Detected** by the voter; not prevented (like R-1) | the key change is a `roster_entry` on all three boards; Check my vote, from the receipt, shows the voter's ballot as "Replaced by a later ballot" | the voter sees the replacement. Not yet run as an attack; the superseded status is tested in voting e2e 10 |
| S36 | Must | Device malware casts a ballot the voter audited, whose randomness is now known | **Blocked** | the spoiled `tc` is refused at all three tiers (409 `spoiled`); a `tc` that was cast can't be spoiled (409 `already_cast`) | casting a spoiled `tc` is refused everywhere. Tested: voting e2e 9, spoil and intake tests, the cast-or-spoil race in the concurrency tests |
| S37 | Must | A voting passkey linked to the login passkey, or reused across elections | **Blocked** | the county refuses a credential that is a login passkey or any election's voting key (409 `credential_exists`); a voting key's credential id is the primary key of `roster_keys`; no table holds both a login passkey and a voting key (DESIGN §10.1) | no voting-key credential id appears in `passkeys`. Tested: county voting-key tests, voting e2e 15 |
| S38 | Should | A third party spoils another voter's ballot at a tier the cast hasn't reached yet (its `tc` is on a public board), so that tier refuses it for good | **Blocked** | a spoil is signed by the alias's active voting key over the spoil challenge, and the ballot's proofs bind it to the alias (DESIGN §8.5) | an unsigned or wrongly signed spoil is refused, and the in-flight `tc` stays castable. Tested: spoil tests (S38), voting e2e 9 |
| S39 | Should | A ballot one tier missed makes the voter's next ballot a fresh one under the same number, which the other tiers would record as equivocation | **Blocked** | before encrypting, the client reads every tier's newest ballot of the alias and re-sends the stored one to a tier that lacks it; two different ballots under one number stop the page (`ballot_conflict`) (DESIGN §10.4) | the missed ballot is completed at all three tiers and never re-encrypted. Tested: voting-client `runVote` tests, web ballot-flow tests. Not yet driven in a browser |
| S40 | Should | A forged, tampered, replayed, lower-year or too-far-ahead "Start next year" record is fed to a state or county (a network attacker, an impostor at federal's address, or a stub federal), or any record reaches a tier with `DEMO_YEAR_ENABLED` off | **Blocked** | every record is verified against the federal key pinned in config; a stored year with the same hash is a replay and changes nothing, a different hash is logged as a conflict; a record must be for a later year than the newest accepted (and the `VS006` trigger refuses one that isn't after the newest stored) and at most 5 years past the calendar year; the flag off applies nothing; the browser and the simulator verify the records themselves and never take federal's unsigned year (DESIGN §7) | nothing is stored or appended, the refusal is logged on every pass, and the tier's year doesn't move. Tested: server-core demo-year tests, crypto demo-year tests (tag separation both ways), the privileges test (`VS006` for app and owner), the year e2e 6 (every follower refuses each kind; the flag-off county refuses all), federal demo-year tests |
| S41 | Should | A dishonest federal (or a visitor typing in the New election form) puts misleading text in a signed manifest: relabels the teams, names an election to look official, or hides control, bidi-override or invisible characters | **Detected** (relabelling); **Blocked** (unsafe text) | since Phase 5a names are free text, but every follower, `trustee:check` and the browser still pin the contest **structure** to the config template (contest ids, order, options, which optional options run); names are signed in the manifest and shown from that same manifest everywhere; the simulator's trustees' check compares the name, the labels and the year with what it asked for; the schema refuses names out of bounds (1–40 code points for a team, 1–80 for an election, trimmed, NFC, no control, format, bidi or other invisible characters, no leading combining mark, at least one letter or number) and two labels of a contest whose visual skeleton (NFKC, ignorables removed, case-folded) collides; the web renders names only as text (DESIGN §7) | an out-of-bounds or colliding name is refused at create (400) and, signed, by every follower as `malformed`; a structure change is refused as a template mismatch. **Remains:** homoglyphs across scripts (a Latin and a Cyrillic "a") are distinct names, and federal can still sign a misleading but well-formed name, visibly and identically for everyone. Tested: shared labels tests, manifest-v2 tests, follow tests, the year e2e 5, the simulator create tests |
| S42 | Should | A9 who knows someone's registration details uses "Lost your passkey?" to take over their account | **Disclosed by design in the demo** | the recovery check-in needs the application's status token and a fresh application whose **every** detail matches a registration of that county for the current year (the same answer, `no_registration`, whatever differs); the wizard never offers the shared sample identities there and warns that recovering with someone else's details takes over their account; the revoke and the new enrollment are board entries; the recovery is recorded under the simulator's registrar account, and the simulator's log ties it to the visitor's keyed client tag (DESIGN §6, §20) | the victim's passkeys stop working (they see it at sign-in, and the `credential_revoke` on the board) and they recover the same way. Someone who copies a sample identity's public details can still recover that account. This extends R-21 and R-22: the demo checks no identity. Tested: county `recover-account` tests (every outcome, no PII or target id in the answer), simulator recovery tests (the code only in the answer), the simulator year e2e |
| S43 | Should | Federal tries to link one person's registrations across years (a longitudinal profile of who keeps voting) | **Blocked** through the data; timing remains | since Phase 5a the registration year is in the fingerprint's HMAC input (`vs/fp/v2`, except 2026's legacy layout) and in federal's match key, and the state gives a renewal a new random statewide id every year; federal never holds `K_states` (DESIGN §5) | one person's fingerprints differ in every year and never match each other at federal. **Remains:** a renewal's fingerprint arrives at about the time the voter renews, and per-state volumes are visible, so federal can still correlate by timing; R-13 applies on a single host. Tested: state fingerprint tests (2026 bytes equal the v1 layout; 2027 and 2028 differ), federal fingerprint tests, the year e2e 7 |
| S44 | Should | A registration, application or fingerprint is created for a stale year, because a tier hasn't applied federal's newest year record yet or the year ended mid-flight | **Blocked** | the tier that creates a row checks its year: a future year answers 503 `year_not_current` (retryable, nothing written), a passed year 409 or rejected `registration_year_passed`; federal finalize fixes an election's year and open refuses a passed one (`election_year_passed`); each follow pass applies year records before elections (DESIGN §5, §7) | nothing is stored for a year the tier hasn't reached, and an application of a passed year never registers. Tested: county registration-year tests, state registry-year tests, federal fingerprint and election tests, the year e2e 3 |

Phase 5b shows S01–S03, S14 and S23 as red county flags on the map, triggered by the Simulate
cheating buttons (DESIGN §20).

### 5.1 Device-malware detection math (S12)
The device shows the tracking code **before** it learns whether the voter will cast or audit, so
it can't adapt. If each voter audits with probability `p` before casting, a device that cheats on `k`
ballots escapes detection with probability `(1−p)^k`. With `p = 0.10` and `k = 50`, that's
`0.9^50 ≈ 0.5%`. The simulator measures the real detection rate over many runs and compares.

## 6. Residual risks (stated plainly in the report)

- **R-1 Registration-time insider fraud.** A dishonest registrar and state could add fake voters.
  Roster-size checks and audits *detect* inconsistencies but don't *prevent* it. This is the same
  weak point voter rolls have today. Approvals, rejections, enrollment codes and recoveries record
  the acting registrar's id (in the application's `decided_by` and the append-only
  `application_events`), so a dishonest registrar leaves an attributable trail. The state doesn't yet keep the county's signed request,
  so that trail lives at the county only. On the open public demo (2026-12-02) anyone can become a
  registrar, so anyone can issue codes and take over registrations there (for example, run a
  recovery and enroll their own passkey for another applicant). Every such action is recorded
  under that registrar's principal id, so it is attributable to an account, though not to a
  person (R-17, R-18).
- **R-2 Coercion.** Re-voting beats a one-time coercer, but not one who controls the credential until
  polls close. Real coercion resistance needs JCJ-style fake credentials [R8]. Rated equal to mail-in.
- **R-3 Compromised web origin.** The site serves the code that encrypts *and* draws the 3-line
  screen, so malicious code could do both. Mitigations: Benaloh audit checked with the independent
  verifier CLI, Check my vote from a second device, and a published build hash. Not fully solved.
- **R-4 Availability.** All three tiers must be up for full confirmation, so one outage blocks it
  everywhere. Strictly worse than mail-in here.
- **R-5 Trustees.** n-of-n means all four trustees must collude to read individual ballots, which
  is strong secrecy, but one lost key share blocks the tally. Keeping the set at four (not one per
  office) keeps that risk from growing with the map. k-of-n DKG [R16] trades some of that secrecy
  for availability.
- **R-6 Long-term secrecy.** Elliptic-curve ElGamal isn't post-quantum, so encrypted ballots kept on
  public boards could be decrypted by a future quantum computer. This affects similar E2E-V systems too.
- **R-7 Synced-passkey account takeover.** Whoever takes over a voter's Apple or Google account gets
  their passkey. Mitigated by vote notices and re-voting (S13).
- **R-8 Linking aliases to voters.** Until polls close, the county database links aliases to
  voters. Without trustee collusion that reveals only *that* and *when* someone voted, which is
  already public record for mail-in. The link is deleted at close (S24).
- **R-9 Same code at every tier.** All three tiers run the same intake module, so a bug that accepts
  a bad ballot is accepted three times. The three-way check guards against a dishonest tier, not
  against a shared bug. Partial mitigation: the independent verifier re-checks every ballot from the boards.
- **R-10 Timing and IP metadata.** While polls are open, a county insider watching live traffic
  could match a voter's sign-in to an alias's ballot by time or IP address. That reveals that they
  voted, not how. Request logs leave out aliases, tracking codes and voting keys: since Phase 4b
  the tiers' request logs and the front proxy's log lines replace every path segment of 22 or more
  base64url characters with `:redacted` and drop query strings (DESIGN §10.1, §17), and a log
  scan in the voting e2e checks it. The connection metadata itself can't be hidden from the server
  that receives it. After close, see R-24.
- **R-11 Demo key custody.** In test mode one machine holds every tier key, all four trustee shares
  and every simulated voter's keys (the local simulator, DESIGN §20). The demo process also holds
  every database password (`demo-data/secrets.json`). Apart from creating the databases, it uses
  that access only to create the bootstrap codes the simulator's setup needs (the same codes
  `admin:bootstrap` prints), and it hands those over in memory without printing them. The demo shows the *mechanisms*, not a real separation of power.
  The hosted demo (`npm run host`) is the same on its server, where the process also creates
  visitors' registrar and admin codes on request (R-19). Since Phase 4b the simulator's
  `sim-data/votes/<electionId>/<county>.json` links each simulated voter to their voting passkey
  (secret key included) and their ballot's tracking code: whoever reads `sim-data/` knows which
  simulated ballot is whose. Public-mode pruning deletes it with an old election's popularity file
  (DESIGN §20), and a demo reset deletes it.
- **R-12 A compromised state can flag other states' voters.** Every state holds `K_states`, and the
  fake identities are public. So whoever holds `K_states` and one state's signing key can compute
  the fingerprints of another state's voters and send them, pushing those voters to
  `pending_review`. Federal can't tell these from real fingerprints. Detection needs per-state
  volume monitoring, or published per-state counts compared with registry sizes (deferred with
  S14/S17). Real ERIC-style matching has the same weakness.
- **R-13 `K_states` on a single host.** In the dev layout and the hosted demo every tier is
  started with the same `keys/` directory and OS user, so a compromised federal process could read `keys/states_fp.key` and reverse
  fingerprints by trying every identity. "Federal never holds `K_states`" holds at code level: no
  federal or county code loads it, and the launcher passes it to state tiers only. A real deployment
  needs a separate keys directory and OS user per tier.
- **R-14 The ceremony checks are up to the trustees.** Key substitution (S21) and manifest
  equivocation (S22) are caught only if each trustee runs `trustee:check` after finalize and
  before Open. Federal doesn't wait for those checks before it opens, and the `/admin` page shows
  its own verification without blocking Open. A dishonest federal that skips the ceremony can
  therefore open an election under keys it controls. Every honest trustee who runs the check would
  see it fail, and the public `/election` page would show any tier holding a different manifest.
  A real system would require a signed acknowledgement from every trustee before Open. In the
  demo, one person holds every key anyway (R-11). The simulator, acting as the four trustees, runs
  the same checks as `trustee:check` before it opens: its own keys in the manifest, and every tier
  holding the same manifest. So New election (and Randomize) never opens a substituted or
  equivocated manifest (DESIGN §8.2). The manual `/admin` path still doesn't wait.
- **R-15 Deleted links can survive in copies.** Deleting the alias link (S24) removes the rows, but
  copies can outlive them in database backups, write-ahead logs or dumps taken before close. A real
  deployment would keep the link out of backups or purge them after close. The demo runs on a
  local PostgreSQL in the gitignored `demo-data/` (the hosted demo in `host-data/`, which the
  operator keeps out of backups), and the host's `vote_*` databases are excluded from its backups
  (DESIGN §17). A file-sync client that copies `demo-data/` or `host-data/` would also be such a
  copy, which is one more reason to keep them out of synced folders.
- **R-16 Real place names.** The counties are real, so a public demo page saying "Dallas County
  Vote – Confirmed" could be mistaken for official election infrastructure. Every page carries a
  "SIMULATION – not a real election" banner, and every voter identity is a generated fake.
- **R-17 Anyone can disrupt the shared demo world** (2026-12-02). The test controls on the public
  site are open by design (DESIGN §20), so any visitor can close elections, start New election or
  Randomize election (each closes the previous simulator election), Start next year (R-25), have
  every application approved automatically (R-21), or act as any registrar or the
  election admin. Rate
  limits, one job at a time and the caps bound how much, not whether. The buckets shared by all
  visitors (DESIGN §6) let one attacker briefly lock every other visitor out of applying,
  creating elections or issuing registrar codes, for one window (10 minutes or 1 hour); that is
  the accepted trade-off against unbounded storage use. Grants run out after 500 (at most 60 per
  hour, so about 8.3 hours of patient abuse), visitor elections after 20, visitor applications
  after 1800 per county. A reset (`npm run host -- --reset --yes`) restores everything.
- **R-18 Applications on the public demo are readable by anyone.** Anyone can become a registrar
  of any county and read the applications in its registrar queue with the full identity: name,
  date of birth, address, licence number and SSN digits. So **real personal data must never be entered** on the public site. The site
  says so above the register form and offers generated sample identities, which every visitor
  shares.
- **R-19 One host holds everything.** The hosted demo's server holds every tier key, `K_states`,
  every database password, all four trustee shares of every simulated election and every
  simulated voter's passkey, under one OS user. Whoever compromises that server or user controls
  the whole demo. This is the same as R-11 and R-13; three separate tier processes and databases
  on one machine show the mechanisms, not a separation of power.
- **R-20 Denial of service on one server and one tunnel.** All 19 tiers, the simulator and the
  front proxy run on one server behind one tunnel hostname, so an outage or flood of either stops
  the whole demo, not one tier (R-4). The front proxy's per-client budget, in-flight caps and body
  deadlines (DESIGN §17) limit what one client can hold, not a distributed flood. The storage
  guard can also be tripped on purpose by filling append-only rows (S30); after that, every write
  is refused until a reset.
- **R-21 The open demo approves every application automatically** (site restructure, 2026-12-02).
  A simulated registrar stands in for the in-person ID check (DESIGN §5 step 2, §20), so anyone who
  knows a sample identity's details, which are public, can register it. This is the demo, not the
  design.
  - Made-up or mistyped details go straight to the state's DMV check. In the hosted demo, after 10
    `no_match` answers in 10 minutes the state refuses every DMV check from that county until the
    window ends. So a visitor can delay approvals in one county, Simulate registration included,
    for up to 10 minutes (R-17).
  - Enrollment codes are issued only at approval and when the applicant's own browser asks with
    its status token, at most one active code per application. So the loop adds no unbounded rows,
    and the storage guard (S30) still bounds the rest.
  - Held registrations (`pending_review`) are never resolved.
  - Since Phase 5a the voting wizard shows the in-person ID check as a step, "DMV check-in
    (simulated)". It is theatre: it proves only that the browser holds the application's status
    token. A checked-in application is approved at once; any other after 20 s, the fallback for
    the site deployed before 5a, which never checks in (DESIGN §20).
- **R-22 An open-demo registrar can re-vote for a voter** (Phase 4b). On the public demo anyone
  can become a registrar (R-17). Such a registrar can run a recovery for any voter of the county,
  enroll their own sign-in passkey with the recovery code, sign in as that voter, get the same
  alias, make a new voting passkey (which revokes the voter's) and cast a re-vote under the
  voter's alias. Every step is visible and attributable: the recovery is recorded under the
  registrar's principal id (R-1), the revoke and enroll are board entries, the new key is a
  `roster_entry` on all three boards, and the voter's Check my vote shows their ballot as replaced.
  The voter, whose passkeys the recovery revoked, needs their own recovery to vote again. This is
  the demo's open registrar role, not the design: a real registrar is an accountable official
  (S35). Since Phase 5a a visitor doesn't even need the registrar role: "Lost your passkey?" runs
  the same recovery through the simulated registrar for anyone with the voter's details (S42). The
  county records it under the simulator's registrar account; the simulator's log carries the
  visitor's keyed client tag, which is the only link to a client.
- **R-23 The close race** (Phase 4b, accepted for now). Each tier refuses ballots once it has
  applied federal's CLOSED record, and the states and counties apply it by pull, up to one
  `ELECTION_SYNC_INTERVAL_MS` later (5 s by default and in the hosted demo, 2 s in the local demo).
  A ballot cast in that gap can be stored at the tiers that haven't applied CLOSED yet and refused
  at those that have. That leaves a real difference between the tiers, which the reconciler
  reports, and it would block the Phase 5 tally, which needs every county to match at all three
  tiers. An open question for Patrick: have every tier refuse a ballot received after federal's
  signed close time.
- **R-24 Timing after close** (Phase 4b). Deleting the alias links removes the only table that
  ties a voter to an alias. In the same transaction the county sets its voters' session times
  (created, last seen, expiry, revocation) and their sign-in passkeys' last use to the close time,
  so those can't be matched either. But other times and orders remain:
  - at the county, the sign-in passkey's `created_at`, the application's and its events' times,
    and the `credential_enroll` board entry, whose time and place in the board's order show when
    the voter enrolled;
  - at all three tiers, the `roster_entry` and `ballot_cast` board entries (their times and
    order), `roster_keys.added_at`, `ballots.received_at` (also inside every signed confirmation),
    and at the county `roster_pushes.created_at`;
  - the request logs' timestamps, where they are kept.

  So an insider can still match a voter to their alias when registration, the voting passkey and
  the ballot come minutes apart and few other voters act in between, as in the demo, where people
  register and vote in one sitting. That reveals that the voter cast that encrypted ballot, not
  how they voted (extends R-8, R-10 and R-15). Since Phase 5a a voter registers again every year,
  so each renewal adds another application with its times and events at the county, kept by year.
- **R-25 The year record is an availability lever** (Phase 5a). Start next year closes every open
  election and makes every earlier registration stop counting until voters register again. On the
  public demo anyone can press it (R-17): it is limited to 2 per hour per client and 4 per hour for
  everyone, works only one year at a time with no election open, and can move at most 5 years past
  the calendar year; a demo reset returns to the calendar year. A dishonest federal could do the
  same anywhere `DEMO_YEAR_ENABLED` is on, but only visibly: the signed record is on every tier's
  board and recorded with the admin's id. With the flag off (any real deployment) no tier follows a
  record at all (S40).
- **R-26 A year record isn't bound to a demo instance** (Phase 5a). A record carries only the year
  and federal's signing time, not which demo it belongs to. After a reset, someone who can answer
  for federal's address (on the hosted demo, that means being on the server, R-19) could serve an
  old federal-signed record to the followers and move them forward. That only moves the year
  (availability, like R-25), and it is visible on every board.

Two deliberate disclosures of Phase 4b, because this project shows its data openly:
- `GET /ballots?election=&county=&alias=` publishes, at every tier and to anyone, an alias's stored
  cast requests word for word: the encrypted ballot with its proofs and the voter's WebAuthn
  assertion. The client needs it to re-send a ballot one tier missed (S39, DESIGN §10.4). The
  ciphertexts are under the trustees' joint key, the boards and `/reconcile/tcs` already publish
  every `(alias, seq, tc)`, and a re-sent request still goes through the full intake.
- A `ballot_spoiled` board entry carries only `{electionId, countyId, tc}`, not the voter's signed
  spoil request. Each tier checks the signature before it stores a spoil (S38), but a third party
  reading the boards can't verify that the voter authorised it.
