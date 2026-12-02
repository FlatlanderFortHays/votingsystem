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
This document defines what "more secure than mail-in
voting" means for this project, and how the simulator checks it. Design details are in [DESIGN.md](DESIGN.md),
and sources ([R#]) are in [REFERENCES.md](REFERENCES.md).

## 1. The claim, and what we don't claim

The design is a **digital mail-in ballot**, meant to replace postal mail-in voting, so mail-in is
the baseline throughout.

**Claim:** on each row of the scorecard (§4) marked *Yes*, this design gives a stronger guarantee
than postal mail-in voting, and the simulator shows it by running the listed attacks.

**Anonymity claim:** no single office, and no group of government offices, can learn how anyone
voted, and once polls close nothing links a ballot to a voter. The county knows only *that* a voter
took part, as a poll book does today.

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
| G1 Eligibility | Only registered, identity-checked voters can cast a ballot. |
| G2 One voter, one vote | At most one ballot per voter is counted (the last one, if they re-vote). |
| G3 Ballot secrecy | No single office, and no group of government offices, can learn how a voter voted; only per-county totals are ever decrypted, and after close no table links a ballot to a voter. |
| G4 Cast as intended | The encrypted ballot holds what the voter chose (Benaloh audit). |
| G5 Recorded as cast | The ballot each database stored is exactly the one the voter cast (tracking code plus 3 signed confirmations). |
| G6 Counted as recorded | Anyone can check that the results come from the stored ballots (public totals plus decryption proofs). |
| G7 Custody across tiers | County, state and federal hold the same ballots, and any difference is detected. |
| G8 PII privacy | Federal never sees identities, and the public board has none. |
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
| S03 | Must | Insider edits a stored ballot's ciphertext in SQL | **Detected** | `tc` recompute fails; reconciler hash mismatch; board chain check | alert names the `tc`; chain verification fails at that tier |
| S04 | Must | A tier returns a confirmation with a different `tc` | **Detected at cast time** | browser check (DESIGN §10.4) | that line shows red Mismatch; no "confirmed across all 3" |
| S05 | Must | One tier is down during casting | **No loss** | browser retry (and catch-up, Should) | Retrying… until restart, then all 3 Confirmed; counts match; no ballot alert (a returning tier gets a full grace period), but an outage over 5 min is recorded as `peer_unreachable` |
| S06 | Must | Malformed ballot: 2 for one option, or two selections in a contest | **Blocked** at all 3 | 0-or-1 and contest proofs | 400 from every tier; counts unchanged |
| S07 | Must | Replay of an accepted cast request | **No effect** | idempotent intake | same confirmation returned; count unchanged |
| S08 | Must | Cast request re-pointed at another county, election or alias | **Blocked** | the passkey challenge binds election, alias, seq and `tc` | WebAuthn verification fails at every tier |
| S09 | Must | Voter submits a second ballot with the same `seq` | **Blocked** + alert | `(alias, seq)` rule | 409 plus an equivocation alert; first ballot stands |
| S10 | Must | Same person registers in two states (Aurora and Borealis in the test fixture) | **Detected** | federal fingerprint match | both registrations `pending_review` (`cross_state_match`); the first county's unused enrollment code is superseded; rosters (built with voting) take only `registered` voters. Tested: e2e 5, federal and state tests |
| S11 | Must | Same person registers twice in one state | **Blocked** | state dedup | second application rejected (`already_registered`, same licence). Same name and birth date with a different licence is held as `pending_review` instead. Tested: e2e 3 and 4, state registry tests |
| S12 | Must | Device malware flips selections; voters audit with probability p | **Detected** at the expected rate | Benaloh audit | measured detection rate within the confidence interval of `1 − (1−p)^k` |
| S13 | Should | A stolen passkey casts a ballot | **Detected + overridden** | vote notice, re-vote | final tally has the real voter's choice; notice sent |
| S14 | Must (Phase 5) | A county pads its roster with fake aliases | **Detected** | roster size vs state registry count | alert at the state; the county is flagged on the map (DESIGN §11.4) |
| S15 | Must | Rogue trustee key with no valid proof of knowledge | **Blocked** | PoK check at upload, and again in the manifest by every tier, the browser and `trustee:check` | key rejected; ceremony can't finish. A rogue key `K' − ΣK_j` with a copied proof, the identity key, a key proven for another election or trustee, and a manifest carrying a rogue key are all refused. Tested: election e2e 5 and 6, federal election route tests, follow tests, crypto and web election tests |
| S16 | Must | Trustee publishes a false decryption share | **Blocked** | decryption proof checked at every tier | share rejected; not certified |
| S17 | Could | Mass fake recoveries in one county | **Detected** | recovery-rate anomaly | alert |
| S18 | Could | A tier rewrites its own history and re-signs the chain | Partly detected (ballot sets diverge); fully with countersigned checkpoints | reconciler; checkpoints | alert |
| S19 | – | DoS on one tier | **Not mitigated**: confirmation blocked | – | documented only (R-4) |
| S20 | Should | A forged, tampered, replayed or regressing lifecycle record or manifest (network attacker, or an impostor at federal's address) | **Blocked** | the federal key pinned in config; sequence, chain and transition rules at every state and county and in the browser | nothing past the valid prefix is applied, the refusal is logged at every pass, and `/election` marks the record not verified. Tested: election e2e 9, follow tests, crypto record tests, web election tests |
| S21 | Should | A federal admin uploads a key in a trustee's name (key substitution) | **Detected** before Open, if the trustee runs the check | `trustee:check` compares the manifest's key with the trustee's own share | `key_substituted`, exit 2. Tested: election e2e 6, trustee check tests |
| S22 | Should | A dishonest federal signs two manifests and shows trustees one and the tiers the other (equivocation) | **Detected** | `trustee:check` asks every state and county which manifest it holds; followers compare federal-signed copies | `manifest_equivocation`, exit 2; a follower logs `record_conflict` / `manifest_conflict`, but never for an unsigned copy; the simulator's Randomize refuses to open (`manifest_refused`). Tested: trustee check tests, follow tests, simulator randomize tests |
| S23 | Must (Phase 5) | A county reports more ballots than it has registered voters (ballot stuffing) | **Detected** | ballot count vs the state's registered count, at all three tiers; extra ballots also fail S01 | the county is flagged on the map, "more votes than registered" (DESIGN §11.4) |
| S24 | Must (Phase 4b) | After polls close, an insider with full access to a county database tries to find which ballot is whose | **Blocked** | the alias link is deleted when the county applies CLOSED; ballots are signed with a per-election voting passkey that never appears in the login tables (DESIGN §10.1) | a scan after close finds no table at any tier linking a voter to an alias or voting key |
| S25 | Should | The government offices (federal and the states) team up to decrypt one voter's ballot | **Blocked** | federal holds one of four trustee shares; the others belong to both teams' observers and the auditor, and decryption is n-of-n | combining with fewer than all four shares is refused (crypto tests) |
| S26 | Should | A9 reads another applicant's enrollment code from the public simulator | **Blocked** | no codes in `GET /sim/status` (only a count); the simulated registrar holds a code only from an approval or from the applicant's own request; `POST /sim/my-code` releases a code only after the county itself confirms that application's status token, and is limited to 30 attempts per 10 minutes per client plus the county's own status budget (DESIGN §20) | a wrong token or another application's id gets 404, the status holds no code, and no code, token or client address appears in any log. The status token is the key: whoever holds it can collect the code and create the first passkey, so the site tells the applicant to keep the status code private until their passkey exists (DESIGN §15). Tested: simulator my-code and auto-approve tests, hosted e2e |
| S27 | Should | A9 spoofs or omits `cf-connecting-ip` to get the simulator's and peers' local rate-limit budget | **Blocked** | the front proxy refuses a request without exactly one valid header and sets exactly one itself; at the tiers any header at all means visitor, and an invalid one shares the `invalid-client-ip` bucket (DESIGN §6, §17) | no request through the proxy is ever counted as local. Tested: rate-limit tests, proxy tests, public-gate tests |
| S28 | Should | A9 smuggles a request or injects headers through the front proxy (for example a forged `x-vs-*` tier signature, a second `cf-connecting-ip`, or a conflicting `content-length` and `transfer-encoding`) | **Blocked** | Node's strict parser, bodies buffered and re-sent with an exact `content-length`, an allowlist of seven request headers (every `x-vs-*`, `cf-*` and forwarding header dropped), no upgrades or CONNECT, traversal and encoded separators refused (DESIGN §17) | raw-socket smuggling attempts are refused before any upstream sees them. Tested: proxy tests, hosted e2e |
| S29 | Should | A9 floods Randomize, grants, applications or elections, rotating addresses within a /56 or /48 | **Limited** | per-client limits plus buckets shared by all visitors (DESIGN §6), the simulator's global limits (§20), and visitor caps: at most 20 visitor elections (`sim-` ids reserved) and 1800 visitor applications per county (§14) | Randomize and Simulate registration keep their reserved room: 70 elections and 200 applications per county. A visitor can block other visitors for one window (R-17). Tested: county hosted-limits, federal election-limit and public-gate tests |
| S30 | Should | A9 fills the server's disk through the open registrar role, logins or other append-only rows | **Limited** | per-client and per-account limits (registrar codes and recoveries: 20 per 10 minutes per client and per registrar account, 200 per county for all visitors; logins 20 per minute per client), plus the storage guard: above 6 GiB of `host-data/` or under 1 GiB free, every POST gets 503 `storage_full` (DESIGN §17) | storage stays bounded; the guard can be tripped on purpose, and then writes are refused until a reset (R-20). Tested: proxy and hosted unit tests (not yet in a real hosted run) |
| S31 | Should | A9 sends slow bodies (slowloris) to hold the front proxy's upstream slots | **Limited** | a POST body is read before it takes an upstream slot, at most 64 at once and 4 per client, within 10 s (408, socket destroyed); headers within 20 s, the whole request within 30 s (DESIGN §17) | a stalled body holds no upstream slot and ends at the deadline. Tested: proxy tests |
| S32 | Should | A9 uses the register form as an "Am I registered?" lookup for someone else | **Disclosed by design: one fact** | the state's DMV check runs first and needs every detail to match the DMV record. Only then does the registry's licence check answer `already_registered`. Applies are limited (5 per 10 minutes per client, 60 per 10 minutes per county for all visitors, DESIGN §6), and every wrong guess spends the county's DMV `no_match` budget (§5) | the applicant's own status shows only `rejected` / `already_registered`. The website says "It looks like you are already registered" and opens sign-in carrying only the county and the fixed `notice=already-registered` flag. No other application's id, status, code or county is ever shown. Like the public "Am I registered?" lookups many US states offer, it needs the person's details. Tested: web register-flow and routes tests, registration e2e (S11), the simulator's duplicate-identity handling |

Phase 5 shows S01–S03, S14 and S23 as red county flags on the map, triggered by the Simulate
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
  voted, not how. Request logs leave out aliases and voting keys, but the connection metadata
  itself can't be hidden from the server that receives it.
- **R-11 Demo key custody.** In test mode one machine holds every tier key, all four trustee shares
  and every simulated voter's keys (the local simulator, DESIGN §20). The demo process also holds
  every database password (`demo-data/secrets.json`). Apart from creating the databases, it uses
  that access only to create the bootstrap codes the simulator's setup needs (the same codes
  `admin:bootstrap` prints), and it hands those over in memory without printing them. The demo shows the *mechanisms*, not a real separation of power.
  The hosted demo (`npm run host`) is the same on its server, where the process also creates
  visitors' registrar and admin codes on request (R-19).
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
  holding the same manifest. So Randomize election never opens a substituted or equivocated
  manifest (DESIGN §8.2). The manual `/admin` path still doesn't wait.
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
  site are open by design (DESIGN §20), so any visitor can close elections, start Randomize
  election, have every application approved automatically (R-21), or act as any registrar or the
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
