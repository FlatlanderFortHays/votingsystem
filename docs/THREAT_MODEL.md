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
Phase 5b (2026-12-04) built the count, Simulate cheating and the cheating flags: S01–S03, S14, S16
and S23 are now tested end to end through Simulate cheating, the Count job's lying trustee and the
cheat and count e2e tests. The count is decided **two of three** per county (DESIGN §12), which
changed S01's outcome from "tally blocked" to "not counted" and S25's from "Blocked" to "Blocked
unless two tiers collude". It added scenarios S45–S50 and residual risks R-27 to R-30, and updated
R-5 and R-23.
The enrollment passphrase (2026-12-04, DESIGN §5, §6, §9) closes the mailed-letter gap: in a real
election the enrollment code arrives by mail, and until then the code alone created the voter's
first passkey. Now a registration made with a passphrase needs the code **and** a proof of the
passphrase, which never leaves the voter's device; mailed codes have 16 characters and live 14
days; and every tier stores codes under a keyed hash. It added scenarios S51–S54 and residual
risks R-31 and R-32, and updated the scorecard's row 1, S26, S42, R-1, R-11, R-19, R-21 and R-22.
S51–S54 protect against **mail theft and copies of a database**, not against a dishonest registrar,
a county insider who can write to its database, or anyone holding the voter's personal details.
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
- that the demo checks identity at registration: a simulated registrar approves every application from the website automatically (§6, R-21);
- that the enrollment passphrase protects against a dishonest registrar, a county insider who can write to its database, or anyone holding the voter's personal details: it protects a mailed code and the stored codes (§6, R-31).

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
  voters' receipts. Since Phase 5b the count relies on it directly: each county is counted from
  the two databases that agree, so two colluding tiers decide that county's count (S46, R-28).
- At least **one of the four trustees** is honest (n-of-n, for secrecy). Two of them are the rival
  teams' observers, who have no reason to cooperate (DESIGN §8.2).
- The voter's authenticator (phone or security key) isn't compromised.
- The cryptographic primitives (ristretto255, SHA-2, Ed25519, ECDSA P-256) are sound.

## 4. Scorecard: mail-in vs this design

The mail-in baseline is described qualitatively. Back each baseline sentence with a source
before it goes into the final report.

| # | Area | Mail-in baseline | This design | Scenarios | Better? |
|---|---|---|---|---|---|
| 1 | Who is voting | Envelope signature matched by staff: subjective, and varies between jurisdictions | Passkey (UV required) enrolled after an ID check; **each ballot is signed by it**. Since 2026-12-04 the mailed enrollment letter alone can't enroll that passkey: it also needs the passphrase the voter chose when registering | S08, S13, S51 | **Yes** |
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
| S01 | Must | A tier inserts a ballot with no valid passkey signature (DB superuser) | **Detected**; the stuffing county is the odd tier and its ballots are **not counted** (two of three, Phase 5b; before, "tally blocked") | reconciler (the state and federal record `missing_ballot`, the county `extra_ballot`); cheating flag 2 naming the county as the odd one, and flag 1 once its ballots or roster pass the registered voters (DESIGN §11.4); the count basis (§12) | alerts name the county and each `tc` within about 50 s (30 s grace + 2 × 10 s interval, DESIGN §11.2); the basis counts the county two of three from the state and federal, the result equals the honest one, and the county publishes `disputed`. Tested: Simulate cheating's stuff method (`demoCheats`) in the demo cheat tests (N ballots, N roster keys, 2N signed board entries, a chain that verifies and a sweep that finds nothing) and the cheat and count e2e (flagged by the state and federal, the roster grown, odd tier, certified, honest numbers); driven in a browser on the 2026-12-04 walkthrough |
| S02 | Must | A tier confirms a ballot, then deletes it (trigger disabled) | **Detected**; the tossed ballots are **still counted** from the state and federal (Phase 5b) | reconciler (the state and federal record `extra_ballot` against the county); the voter's receipt holds that tier's signed confirmation; cheating flag 2 (the county odd) | alert within about 50 s; Check my vote shows the tier as missing; the basis counts the county two of three from the state and federal. Tested: Simulate cheating's toss method (whole aliases deleted, totals and counters matching what is left) in the demo cheat tests and the cheat and count e2e |
| S03 | Must | Insider edits a stored ballot's ciphertext in SQL | **Detected**; the state is the odd tier and the result is honest (Phase 5b) | the `tc` recomputed from the stored request (built in Phase 4b): before a re-vote subtracts it, in Check my vote and the alias lookup, which refuse to serve it, and in the reconciler's sweep of its own rows (DESIGN §10.3, §11.2); reconciler totals mismatch; board chain check; cheating flag 2 (the state odd) | a `stored_ballot_invalid` alert names the `tc` at the editing tier, the other two record `totals_mismatch` against it; the basis counts the county from the county and federal, and the state publishes `disputed` for it. Tested end to end: server stored-ballot tests (the recompute), Simulate cheating's edit method (rows the stored-ballot check refuses, `tc` unchanged) in the demo cheat tests, and the cheat and count e2e (a state edits a county's ballots; the state is the odd tier; the result is honest) |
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
| S14 | Must (Phase 5) | A county pads its roster with fake aliases | **Detected** (in the browser, Phase 5b) | roster size vs the state's registry count: every tier's `GET /reconcile/summary` gives each county's roster aliases, and the website compares them with the voters the state has registered there for the election's year (cheating flag 1, DESIGN §10.1, §11.4); the padded aliases were never pushed to the state and federal, so their snapshots also differ (flag 2) | the county is flagged on the map, "more votes than registered", with "<county>'s roster lists N voting aliases, but only M voters are registered there for <year>". It is a flag computed in the browser, not an alert recorded at the state (the plan before 5b). Tested: web flags tests (flag 1 by the roster alone), the cheat and count e2e (stuffing grows the county's roster count in `/reconcile/summary`) |
| S15 | Must | Rogue trustee key with no valid proof of knowledge | **Blocked** | PoK check at upload, and again in the manifest by every tier, the browser and `trustee:check` | key rejected; ceremony can't finish. A rogue key `K' − ΣK_j` with a copied proof, the identity key, a key proven for another election or trustee, and a manifest carrying a rogue key are all refused. Tested: election e2e 5 and 6, federal election route tests, follow tests, crypto and web election tests |
| S16 | Must | Trustee publishes a false decryption share | **Blocked** | the Chaum–Pedersen decryption proof, checked against that trustee's key in the manifest and the basis totals: by the browser before the admin uploads, by federal at upload (all or nothing), and again by every state and county before it stores a share (DESIGN §8.6) | federal answers 400 `invalid_share` naming the county, contest and option, stores nothing and records a `shares_refused` audit row with the admin's id; the count view lists the refusal; a follower served a false share (a forged federal) refuses that trustee, stores nothing for it and says `refused` on its `/results`; the count completes with the honest shares. Tested: crypto `verifyTrusteeShares` (a share moved by G), federal share tests, server count step tests, the count e2e (a lying trustee refused with its audit row; a follower refusing a tampered share from a stub federal, then completing), the simulator's Count job with a lying trustee (k·G on one share, refused, then certified) and the cheat and count e2e |
| S17 | Could | Mass fake recoveries in one county | **Detected** | recovery-rate anomaly | alert |
| S18 | Could | A tier rewrites its own history and re-signs the chain | Partly detected (ballot sets diverge); fully with countersigned checkpoints | reconciler; checkpoints | alert |
| S19 | – | DoS on one tier | **Not mitigated**: confirmation blocked | – | documented only (R-4) |
| S20 | Should | A forged, tampered, replayed or regressing lifecycle record or manifest (network attacker, or an impostor at federal's address) | **Blocked** | the federal key pinned in config; sequence, chain and transition rules at every state and county and in the browser | nothing past the valid prefix is applied, the refusal is logged at every pass, and `/election` marks the record not verified. Tested: election e2e 9, follow tests, crypto record tests, web election tests |
| S21 | Should | A federal admin uploads a key in a trustee's name (key substitution) | **Detected** before Open, if the trustee runs the check | `trustee:check` compares the manifest's key with the trustee's own share | `key_substituted`, exit 2. Tested: election e2e 6, trustee check tests |
| S22 | Should | A dishonest federal signs two manifests and shows trustees one and the tiers the other (equivocation) | **Detected** | `trustee:check` asks every state and county which manifest it holds; followers compare federal-signed copies | `manifest_equivocation`, exit 2; a follower logs `record_conflict` / `manifest_conflict`, but never for an unsigned copy; the simulator's New election (and Randomize) refuses to open (`manifest_refused`). Tested: trustee check tests, follow tests, simulator randomize tests |
| S23 | Must (Phase 5) | A county reports more ballots than it has registered voters (ballot stuffing) | **Detected** | ballot count (and roster aliases) vs the state's registered count for the election's year, at any of the three tiers (cheating flag 1, DESIGN §11.4); extra ballots also fail S01; a count basis that misstates what a tier holds is refused by that tier (`basis_misstates_self`, `basis_misstates_federal`, `basis_misstates_totals`, DESIGN §12), and `trustee:decrypt` stops with `basis_disputed` when a tier the basis counts on refused it | the county is flagged on the map, "more votes than registered", naming the tier ("Dallas County's database holds 141 ballots, but the State of Texas has only 130 voters registered there for 2026."); the stuffed county is the odd tier and isn't counted (S01). Tested: web flags tests (flag 1 by ballots at each tier), the cheat and count e2e, server re-check tests (each `basis_misstates_*`), the count e2e (a misstating basis refused), the trustee decrypt tests (`basis_disputed`) |
| S24 | Must (Phase 4b) | After polls close, an insider with full access to a county database tries to find which ballot is whose | **Blocked** through the tables; timing remains (R-24) | the alias link is deleted when the county applies CLOSED, in the same transaction that sets the voters' session and passkey-use times to the close time; ballots are signed with a per-election voting passkey that never appears in the login tables (DESIGN §10.1) | a scan after close finds no table at any tier linking a voter to an alias or voting key. Tested: voting e2e 14 (links deleted in the CLOSED apply, `VS004` before it) and 15 (the scan), the simulator voting e2e (Close voting), county close tests (the activity times) |
| S25 | Should | The government offices (federal and the states) team up to decrypt one voter's ballot | **Blocked unless two tiers collude** (two of three, Phase 5b) | federal holds one of four trustee shares; the others belong to both teams' observers and the auditor, and decryption is n-of-n. Under two of three, two colluding tiers (federal and a state, or any two) can make their own equal data a county's "agreed totals", down to a single ballot's ciphertexts, and the trustees then decrypt it; the honest tier looks like the odd one. `trustee:decrypt` prints every two-of-three county with both ballot counts and warns about every counted county of 2 or fewer ballots before it writes anything, and the browser's basis text shows both counts (DESIGN §8.2, §15) | combining with fewer than all four shares is refused (crypto tests). The collusion case is a speed bump, not a guarantee: a trustee who reads the warnings can refuse to decrypt (R-28, S46). Tested: the trustee decrypt tests (the warnings) and web count tests (both ballot counts in the basis text) |
| S26 | Should | A9 reads another applicant's enrollment code from the public simulator | **Blocked** | no codes in `GET /sim/status` (only a count); the simulated registrar holds a code only from an approval or from the applicant's own request; `POST /sim/my-code` releases a code only after the county itself confirms that application's status token, and is limited to 30 attempts per 10 minutes per client plus the county's own status budget (DESIGN §20) | a wrong token or another application's id gets 404, the status holds no code, and no code, token or client address appears in any log. The status token is the key: whoever holds it can collect the code, so the site tells the applicant to keep the status code private until their passkey exists (DESIGN §15). Since 2026-12-04 a code for a registration made with a passphrase (every one from the current site) can't create the first passkey without that passphrase either (S51); a held 16-character code is released only to a page that opts in (`acceptLongCodes`), and the simulated registrar issues such an application at most 3 codes a day (S52). A legacy registration from an older site still enrolls with the code alone (R-31). Tested: simulator my-code, auto-approve and long-codes tests, hosted e2e |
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
| S42 | Should | A9 who knows someone's registration details uses "Lost your passkey?" to take over their account | **Disclosed by design in the demo** | the recovery check-in needs the application's status token and a fresh application whose **every** detail matches a registration of that county for the current year (the same answer, `no_registration`, whatever differs); the wizard never offers the shared sample identities there and warns that recovering with someone else's details takes over their account; the revoke and the new enrollment are board entries; the recovery is recorded under the simulator's registrar account, and the simulator's log ties it to the visitor's keyed client tag (DESIGN §6, §20) | the victim's passkeys stop working (they see it at sign-in, and the `credential_revoke` on the board) and they recover the same way. Someone who copies a sample identity's public details can still recover that account. This extends R-21 and R-22: the demo checks no identity. The enrollment passphrase (2026-12-04) doesn't stop it: the recovery application carries the taker's own **new** passphrase key, and its code needs that one, because recovery is exactly how a forgotten passphrase is fixed (R-31). Tested: county `recover-account` tests (every outcome, no PII or target id in the answer), simulator recovery tests (the code only in the answer), the simulator year e2e |
| S43 | Should | Federal tries to link one person's registrations across years (a longitudinal profile of who keeps voting) | **Blocked** through the data; timing remains | since Phase 5a the registration year is in the fingerprint's HMAC input (`vs/fp/v2`, except 2026's legacy layout) and in federal's match key, and the state gives a renewal a new random statewide id every year; federal never holds `K_states` (DESIGN §5) | one person's fingerprints differ in every year and never match each other at federal. **Remains:** a renewal's fingerprint arrives at about the time the voter renews, and per-state volumes are visible, so federal can still correlate by timing; R-13 applies on a single host. Tested: state fingerprint tests (2026 bytes equal the v1 layout; 2027 and 2028 differ), federal fingerprint tests, the year e2e 7 |
| S44 | Should | A registration, application or fingerprint is created for a stale year, because a tier hasn't applied federal's newest year record yet or the year ended mid-flight | **Blocked** | the tier that creates a row checks its year: a future year answers 503 `year_not_current` (retryable, nothing written), a passed year 409 or rejected `registration_year_passed`; federal finalize fixes an election's year and open refuses a passed one (`election_year_passed`); each follow pass applies year records before elections (DESIGN §5, §7) | nothing is stored for a year the tier hasn't reached, and an application of a passed year never registers. Tested: county registration-year tests, state registry-year tests, federal fingerprint and election tests, the year e2e 3 |
| S45 | Should | A9 presses Simulate cheating on the public demo: the demo process writes straight into a county's or state's database with that tier's owner role and signs with its key (Phase 5b) | **Disclosed by design in the demo; Detected and Limited** | it is the demonstration: the reconcilers, the stored-ballot sweep, the cheating flags and the two-of-three basis catch it (S01–S03, S14, S23). Bounds: `sim-` elections only, only while OPEN or CLOSED (never after the count started), the county itself (stuff, toss) or its state (edit) only, N 1–50, at most 10 cheats per election ever, 4 per hour per client and 12 per hour for all visitors, one job at a time; it holds federal's count-look lock so it never races Start the count; its errors are reduced to fixed codes, never database text (DESIGN §17, §20) | each cheat is recorded in `sim-data/cheats/<id>.json` with the client's keyed tag and listed on the election's page; the counted result stays honest; only a demo reset undoes the write (R-27). Tested: simulator cheat tests (route order, the cap, the limits, fixed texts), demo cheat tests (each method, the lock, `too_late` at TALLYING, no URL in an error), the hosted e2e (one cheat through the proxy) |
| S46 | Should | Two dishonest tiers of a county (the county and its state, or either with federal) hold identical altered data and outvote the honest third (Phase 5b) | **Not prevented: the stated trust assumption**; visible | the two-of-three basis counts the two agreeing databases; the honest tier is named as the odd one, publishes `disputed` with its own totals hash on its board, and the cheating flags name it as the odd one too; certify checks only agreeing tiers, so it succeeds | the honest tier's `disputed` result and its alerts stay public and verifiable, but nobody can tell from the data which side is right without the voters' receipts (§3; Check my vote at all three tiers). The privacy side of it is S25 and R-28. Not run as an attack |
| S47 | Should | Federal misstates the count basis: what it saw at a tier, its own snapshot, or why a county is withheld (Phase 5b) | **Blocked** where a tier can see it; otherwise **Detected** (withholding only) | every follower re-checks the basis for its own counties (DESIGN §12): a misstated snapshot of a reachable tier is refused by that tier (`basis_misstates_self`), a misstated federal snapshot by every follower (`basis_misstates_federal`); a county withheld `totals_unavailable` while federal's own observation is the agreed digest is refused by every verifier (`checkCountBasis`); `totals_malformed` is refused by an agreeing follower whose totals fit (`basis_misstates_totals`); a basis that doesn't follow the two-of-three rule is refused by everyone. Calling a tier unreachable, or withholding as `too_few_observations`, can only withhold a county: visible on every page and logged as evidence by the tier that matches federal | a refused basis is never stored, is logged at error on every pass, shows as `refused` on that tier's `/results`, stops `trustee:decrypt` (`basis_disputed`) and certify (`basis_refused`) when the refusing tier is an agreeing one. Tested: crypto `checkCountBasis` tests (every reason, the `totals_unavailable` rule), server re-check tests, the count e2e (a basis misstating pine refused by pine) |
| S48 | Should | Federal signs two count bases for one election and shows trustees one and the tiers another (equivocation, Phase 5b) | **Detected** | the basis binds to record 5 (`tallyingRecordHash`, `at`); `trustee:decrypt` asks every state and county which basis it accepted (`basis_equivocation`, exit 2); a follower that already stored a basis logs a different, validly signed one as `basis_conflict` and keeps its own; the simulator's Count job fails `basis_equivocation` (DESIGN §8.2, §12) | no trustee decrypts against an equivocated basis; the conflict is in every follower's log. Tested: trustee decrypt tests, server count step tests, simulator count tests |
| S49 | Should | Federal withholds a county, withholds or delays the shares, or refuses to certify; or a trustee withholds its shares (Phase 5b) | **Not mitigated** (availability), **visible** | a withheld county is named with its reason on the election's page and in every tier's `withheld` result; each trustee's share status (`waiting`) is on every tier's `/results` and the page; record 6 is simply missing. n-of-n means one trustee withholding blocks the count (R-5) | the count stalls in the open: the page shows Tallying with the missing step, and nobody can certify without every share. Documented only |
| S50 | Should | A dishonest state or county refuses a correct basis or never publishes its results (Phase 5b) | **Limited**: blocks only where it agrees | an odd tier's refusal is only a warning for `trustee:decrypt` and the Count job, and certify checks only agreeing tiers, so an odd tier can't block anything. A tier the basis counts on can block the trustees (`basis_disputed`) and certify (`basis_refused` or `results_missing`) | an availability attack, visible on that tier's `/results` and `/manage/election`. Tested: trustee decrypt tests (a refusing odd tier is a warning), simulator count tests (`basis_refused` by an agreeing tier fails, by an odd one continues), federal certify tests (odd tiers not required) |
| S51 | Should | A thief intercepts a voter's mailed enrollment letter (the 16-character code) and tries to create the voter's first passkey (2026-12-04) | **Blocked**: the code alone is not enough | the code is bound to the passphrase key stored with the application, decided by the stored row, never by the client; options without a proof answer `passphrase_required` and write nothing; a wrong proof answers `passphrase_mismatch` and is counted; the 5th wrong proof cancels the code, and the county records an `enrollment_code_cancelled` event (actor `county`, no secret) on the application; the passphrase never left the voter's device, and the key's salt is released only to the holder of a valid code (DESIGN §6) | no passkey is created; after 5 wrong proofs even the right passphrase gets `invalid_code`; the event is on the application, and the voter gets a new code from the registrar. The thief can still cancel the code on purpose (R-32). Protects against mail theft, not against a registrar or anyone holding the voter's details (R-31). Tested: the passphrase e2e (an intercepted code refused; 5 wrong cancel, with the event; a new code works), server and county passphrase tests, the 2026-12-04 browser walkthrough |
| S52 | Should | A thief who holds a live code guesses the passphrase online (2026-12-04) | **Limited** | at most 5 wrong proofs per code, then the code is cancelled; each try needs a fresh one-time challenge, and the challenge and options routes share the county's enrollment-code budget (10 per 10 minutes per client, times the multiplier), so about 5 guesses per window per client per county; every answer is the same generic text; the passphrase rules (12 characters or 3 words, not the name); a new code needs a registrar. In the demo the simulated registrar issues an application at most 3 long codes a day, so about 15 guesses a day per application from that path (DESIGN §6, §20) | `proof_failures` never passes 5, even under parallel tries, and equals the number of `passphrase_mismatch` answers; the next request is `invalid_code`. Tested: server passphrase tests (the count, concurrency, the shared rate limit), the simulator long-codes tests (3 a day) |
| S53 | Should | Someone with a read-only copy of a tier database (a backup, a dump, a leaked replica) tries to recover or test live enrollment codes, or a voter's passphrase (2026-12-04) | **Blocked** for codes; weak passphrases stay guessable offline (R-31) | v2 code hashes are HMAC-SHA256 under a key derived from the tier's signing key, which is not in the database (DESIGN §9); a mailed code has 80 bits; proof challenges are stored as hashes; `passphrase_keys` holds only the public key, salt and parameters, so each passphrase guess costs one Argon2id run (32 MiB, 3 passes), and a passphrase found that way is useless without a live code | for a known code, neither the v1 SHA-256 nor an HMAC under another tier's derived key matches its stored hash; only the tier identity's does. Codes issued before the deploy (v1, 12 characters, 15 minutes) stay unkeyed until used or expired. Tested: server code-hash tests, the passphrase e2e (a stolen code table read as the superuser) |
| S54 | Should | A captured passphrase proof is replayed, or re-pointed at another code, county or time (2026-12-04) | **Blocked** | the proof is signed with its own tag (`vs/sig/enroll-proof/v1`) over the county id, the purpose, the challenge id, the 32-byte challenge, its expiry and a hash of the code; the challenge is single use, 120 s, bound to one code and spent before the signature is checked; the county verifies with its own id, the stored expiry and the typed code (DESIGN §6, §9) | a replay is `passphrase_challenge_invalid` (spent); code A's challenge sent with code B is `passphrase_challenge_invalid` and leaves A untouched; a signature made for code A on B's challenge is `passphrase_mismatch` and counted; changing any field, or using another tag, fails verification. Tested: crypto passphrase vectors (every field, every other tag), server passphrase tests, the passphrase e2e |

Phase 5b shows S01–S03, S14 and S23 as red county flags on the map, triggered by the Simulate
cheating buttons (DESIGN §11.4, §20), and the count's two-of-three basis keeps the result honest;
S16 is shown by the Count job's lying trustee. All six are tested end to end (the cheat and count
e2e, the count e2e). One `npm run scorecard` over every Must scenario is still to come.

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
  person (R-17, R-18). The enrollment passphrase (2026-12-04) leaves this **unchanged**: it
  protects against mail theft and database copies (S51–S54), not against a dishonest registrar or
  a county insider who can write to its database. Such an insider can issue codes, insert a
  passphrase key of their own or bind a code to it directly (see also S35); that is detected
  (application events, board entries, the voter's receipt), not prevented (R-31).
- **R-2 Coercion.** Re-voting beats a one-time coercer, but not one who controls the credential until
  polls close. Real coercion resistance needs JCJ-style fake credentials [R8]. Rated equal to mail-in.
- **R-3 Compromised web origin.** The site serves the code that encrypts *and* draws the 3-line
  screen, so malicious code could do both. Mitigations: Benaloh audit checked with the independent
  verifier CLI, Check my vote from a second device, and a published build hash. Not fully solved.
- **R-4 Availability.** All three tiers must be up for full confirmation, so one outage blocks it
  everywhere. Strictly worse than mail-in here.
- **R-5 Trustees.** n-of-n means all four trustees must collude to read individual ballots, which
  is strong secrecy, but one lost key share blocks the tally, and so does one trustee who withholds
  its decryption shares (S49; Phase 5b shows each trustee's state on every tier's `/results`).
  Keeping the set at four (not one per office) keeps that risk from growing with the map. k-of-n DKG [R16] trades some of that secrecy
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
  (DESIGN §20), and a demo reset deletes it. Since 2026-12-04 `sim-data/voters/` also holds each
  simulated voter's passphrase seed, the stand-in for a passphrase (DESIGN §20).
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
  simulated voter's passkey and (since 2026-12-04) passphrase seed, under one OS user. Every
  tier's code-hash key is derived from its signing key, so whoever holds `keys/` can also check
  guesses against the stored code hashes. Whoever compromises that server or user controls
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
    and the storage guard (S30) still bounds the rest. Since 2026-12-04 an application with a
    passphrase gets at most 3 of its 16-character codes a day from the simulated registrar (S52).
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
  visitor's keyed client tag, which is the only link to a client. The enrollment passphrase
  (2026-12-04) doesn't change the outcome. For a registration with a passphrase, the code from the
  registrar's older recovery route now needs the voter's passphrase, but `recover-account` (and
  "Lost your passkey?") binds its code to the **new** passphrase key of the fresh application, and
  that key is the taker's own. A registrar who can read the voter's details in the queue can file
  such an application (R-31).
- **R-23 The close race** (Phase 4b, accepted for now). Each tier refuses ballots once it has
  applied federal's CLOSED record, and the states and counties apply it by pull, up to one
  `ELECTION_SYNC_INTERVAL_MS` later (5 s by default and in the hosted demo, 2 s in the local demo).
  A ballot cast in that gap can be stored at the tiers that haven't applied CLOSED yet and refused
  at those that have. That leaves a real difference between the tiers, which the reconciler
  reports. Since Phase 5b it **no longer blocks the count**: the county is counted from the two
  databases that agree, and the third is the odd one (the late ballot is counted only if two tiers
  hold it). Start the count refuses (409 `followers_closing`) for 60 s after federal's CLOSED
  record while any state or county still reports OPEN, so a follower that is only a few seconds
  behind isn't counted out; after that a lagging tier is treated like an unreachable one for its
  counties (DESIGN §7). An open question for Patrick remains: have every tier refuse a ballot
  received after federal's signed close time.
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
- **R-27 Simulate cheating is an intended lever on the public demo** (Phase 5b). To show what the
  checks catch, the demo process can write any county's or state's database as that tier's owner
  role and sign board entries with that tier's key (DESIGN §17), and on the public site any visitor
  can make it do so (S45). It extends R-11 (one process holds every database password and key),
  R-17 (anyone can disrupt the shared demo) and R-19 (one host holds everything). Bounds: `sim-`
  elections only, OPEN or CLOSED only, N at most 50, at most 10 cheats per election, 4 per hour per
  client and 12 per hour for everyone; errors are reduced to fixed codes so no database URL leaks.
  A cheat can't change a counted result (two of three ignores the odd database), but it can make an
  election's county withheld (stuff a county and edit it at its state: all three differ), and only
  a demo reset undoes the write. The race with Start the count that the first design left open (a
  cheat landing between federal's look at a tier and record 5, so that tier refuses a basis that
  described it truthfully) is closed: the cheat holds federal's count-look lock until its write
  commits, and start-count holds it from its look until record 5 commits.
- **R-28 Two of three decides the count, and two colluding tiers decide what is decrypted**
  (Phase 5b). The trust assumption (§3) that two of a county's three tiers are honest is now what
  the count rests on: two dishonest tiers with identical data become the basis, and the honest third
  can only publish `disputed` with its own totals hash (S46). They also choose the ciphertexts the
  trustees decrypt, down to a single ballot's, so federal and a state together could have one
  voter's ballot decrypted as a "county result" (S25). The mitigation is a speed bump, not a
  guarantee: `trustee:decrypt` prints every two-of-three county with the outvoted tier and both
  ballot counts and warns about every counted county with 2 or fewer ballots before it writes
  anything, the website's basis text shows both counts, and every step is on the boards.
- **R-29 Per-county results can reveal individual votes in tiny counties** (Phase 5b). Only
  per-county totals are ever decrypted, but they are public, so in a county where very few people
  voted the totals can show how each of them voted (one voter: exactly). This is inherent to
  publishing per-county counts, as with small precincts today. At the demo's default scale every
  county has at least 20 registered simulated voters, of whom 55–85% vote (at least 11 ballots); at
  a small scale (for example `scale` 0.05) a county can
  have only a handful, and a visitor who votes there next to them can be identified from the
  numbers. `trustee:decrypt` warns about counts of 2 or fewer. The simulator's count summary
  therefore keeps only aggregates (how many choices it recorded, not the per-team split), so the
  page can't subtract the simulated votes from a county's result to reveal the visitors' choices.
- **R-30 A stalled count is looked at less often** (Phase 5b). Every tier's count loop backs off an
  election that makes no progress for 6 passes (an abandoned count whose shares never come, a
  refused basis), up to one pass a minute, to spare the 19 tiers. A count that resumes (a new
  upload, a new basis, any refusal federal records) resets it at once, but a tier whose own problem
  clears without federal's view changing (for example a peer that comes back) can take up to 60 s
  to notice. Certify then answers `results_missing` until it does; the Count job retries.
- **R-31 What the enrollment passphrase doesn't cover** (2026-12-04). It protects a mailed code
  against theft (S51, S52) and the stored codes against a copy of a database (S53, S54). Its limits:
  - **Legacy and key-less paths enroll with the code alone.** A registration filed without a
    passphrase key (an older site during the deploy window or before, an API client) gets
    12-character, 15-minute codes that need no passphrase, end to end. A key-less recovery
    application gets a code-alone recovery code, meant to be handed over in person. And the key
    that decides a voter's later letters is that of the account's newest registered application:
    if that one has no key, later letters downgrade to code alone even when an older application
    had one (DESIGN §5).
  - **Registrars and holders of the voter's details.** A dishonest registrar can take over a
    not-yet-enrolled or enrolled account with `recover-account` and a passphrase key of their own:
    it is detected (an `enrollment_code_issued` or `passkey_recovery` event with the registrar's
    id, a `credential_revoke` on the board for an enrolled voter, the voter's own enrollment later
    refused or their passkeys gone) but not prevented. In the demo anyone holding a voter's details
    can do the same through `/sim/recovery-check-in` (S42, R-22).
  - **An insider who can write to the county database** is unaffected: they can issue codes or
    keys directly (R-1, S35), detected but not prevented.
  - **Offline guessing from a database copy.** `passphrase_keys` holds each public key with its
    salt, so a copy allows an offline Argon2id search of weak passphrases (one 32 MiB, 3-pass run
    per guess, per voter). A passphrase found that way still needs a live code to be of any use
    (S53).
  - **A forgotten passphrase** can't be looked up by anyone: the voter re-registers in person
    ("Lost your passkey?" with a new passphrase). A passphrase chosen in a recovery is not
    remembered for later letters from the registrar, which need the registration's passphrase.
  - **The browser.** A JavaScript string can't be wiped: the page drops its references and zeroes
    the seed, but a copy of the passphrase may stay in memory until it is collected. Malware on
    the voter's device (A3) sees the passphrase as it is typed.
  - **Simulated voters have no passphrase.** Each holds a random seed in `sim-data/` and registers
    its public key directly with claimed Argon2id parameters, a documented simulation shortcut
    (DESIGN §20). The county can't tell, by design: it accepts parameters within bounds that it
    can't check, so a client could also register a cheaper key than the website makes (no lower
    than the bounds).
- **R-32 A stolen code can be cancelled on purpose** (2026-12-04). Whoever holds a voter's code (a
  stolen letter, or in the demo the application's status token) can send 5 wrong passphrases and
  cancel it. That is availability only: no passkey is created, the cancellation is recorded on the
  application (`enrollment_code_cancelled`), and the voter asks the registrar for a new code (in
  the demo the simulated registrar issues one, at most 3 long codes per application a day; after
  that the voter uses "Lost your passkey?"). The enrollment-code budget is per client only, with no
  bucket shared by all visitors, so spending it doesn't lock other visitors out of enrolling.

Two deliberate disclosures of Phase 4b, because this project shows its data openly:
- `GET /ballots?election=&county=&alias=` publishes, at every tier and to anyone, an alias's stored
  cast requests word for word: the encrypted ballot with its proofs and the voter's WebAuthn
  assertion. The client needs it to re-send a ballot one tier missed (S39, DESIGN §10.4). The
  ciphertexts are under the trustees' joint key, the boards and `/reconcile/tcs` already publish
  every `(alias, seq, tc)`, and a re-sent request still goes through the full intake.
- A `ballot_spoiled` board entry carries only `{electionId, countyId, tc}`, not the voter's signed
  spoil request. Each tier checks the signature before it stores a spoil (S38), but a third party
  reading the boards can't verify that the voter authorised it.
