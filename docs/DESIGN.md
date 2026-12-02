# VotingSystem: design

Status, 2026-12-02: §18 Must items 1–4, Phase 4a, the hosting phase and the site restructure are
built.
- Built in Phase 1: the workspace skeleton, config and keys, bootstrap SQL, server-core, the signed
  board, the reconciler, and the ballot cryptography package.
- Built in Phase 2: registration (§5), passkeys and sessions (§6), passkey recovery, and the
  register, enroll, login and registrar pages of the website.
- Built in Phase 3: the election lifecycle and the federal-signed manifest (§7), the trustee key
  ceremony and the trustee CLI (§8.2), election admins at federal (§6), and the `/admin` and
  `/election` pages.
- Built in Phase 4a: the 19-tier config with a six-tier test fixture (§3), the ballot template and
  the four trustees (§7, §8.2), public `GET /counts` (§11.1, §14), the local demo `npm run demo`
  (§17), the simulator with Randomize election, Simulate registration and Approve pending (§20;
  Approve pending was later replaced by the automatic simulated registrar), and the county map,
  SIMULATION banner and test-controls panel on the website (§15).
- Built in the hosting phase (2026-12-02): the public site `https://votingsystem-61a.pages.dev` is
  the full demo. `npm run host` runs the 19 tiers, the simulator and a front proxy on one server
  behind one tunnel hostname (§3, §17). With it came rate-limit client classes and shared visitor
  buckets (§6), bounds on elections and applications (§14), the simulator's public mode with open
  test controls, "Become a registrar" and "Become election admin" (§20), and each applicant's own
  enrollment code on the Register page (§15).
- Built in the site restructure (2026-12-02):
  - the website offers two choices, **Vote** and **Manage Election** (§15);
  - a guided Register to vote flow shows the checks live, then delivers the code and creates the
    passkey in the same tab;
  - the voter's page lists the open elections; casting a ballot is Phase 4b;
  - the **automatic simulated registrar** replaced Approve pending registrations (§20);
  - the simulator status format is now `vs-sim-status/v3`.
- Not built yet: voting (Phase 4b), and the count, cheating flags and scorecard (Phase 5).

**Redesign, 2026-12-01 (Patrick).** The demo moves to real places and a simpler election, and the
rest of the build follows it (§18):
- 3 real states and 15 real counties around Dallas, so 19 tier databases (§3), shown on a county
  map (§15);
- one contest per election, Team A, Team B and sometimes Team C, created by a **Randomize
  election** test button (§7, §20);
- four named trustees instead of one per office (§8.2);
- a separate voting passkey per election, and the county forgets which alias is whose when polls
  close (§10.1);
- test controls (randomize, simulate registration and voting, close, count, simulate cheating)
  served by a local simulator that uses only the public APIs (§20);
- two cheating flags on the map: more votes than registered voters, and county, state and federal
  disagreeing (§11.4).

Sections describe the redesigned system. Where something is not built yet, the section says so.

This document is the source of truth for how the system works. When code and this document
disagree, fix one of them on purpose.

Companion docs: [THREAT_MODEL.md](THREAT_MODEL.md) (what we claim and how we test it) and
[REFERENCES.md](REFERENCES.md) (sources, cited here as [R#]).

---

## 1. Purpose and scope

This is a **simulated** online voting system built as a CSCI 625 (Security and Privacy) final
project. It is a **digital mail-in ballot**: its goal is to replace postal mail-in voting. Using
the same databases for in-person voting (for example, as live poll books) is future work, not
part of this project. It covers:

1. simulated voter registration;
2. simulated voting in counties;
3. county, state and federal databases that **each record every vote** and cross-check each other.

Votes are anonymous in the same sense as today's elections: the county may know **that** a voter
voted, but no office, and no group of government offices, can learn **how** they voted (§8.2,
§10.1).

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
| Database | Tests, the local demo and the hosted demo use a **local embedded Postgres** (§17), so the 19 demo databases never touch a shared host. The hosted demo (2026-12-02) runs its own in `host-data/` on its server, not the shared production Postgres over an SSH tunnel that was planned before. The guardrails in §17 still apply to `npm run dev` against a database host. Host-specific details are kept out of this public repo. |
| Hosting | Website on **Cloudflare Pages** (static build of `web/`, deployed automatically from `main`). Since the hosting phase (2026-12-02) the 19 tiers, the simulator and a **front proxy** run on one server (`npm run host`), published through **one Cloudflare Tunnel hostname**, the API origin, with one path prefix per tier instead of one hostname per tier (§3, §17). The API origin reaches the Pages build only through the build-time variable `VITE_VS_API_ORIGIN` (production environment only), so it is never committed. |
| Repo | Public on GitHub. Secrets, keys and host details are never committed. |
| Scale | Jurisdictions come from `config/jurisdictions.json`. Since 2026-12-01 the default is 3 real states and 15 real counties around Dallas: 19 tier databases (§3). Tests keep a small fictional six-tier topology as a fixture, `config/jurisdictions.test.json`. |
| Framing (2026-12-01) | A **digital mail-in ballot**. The scorecard compares it with mail-in voting; in-person voting is out of scope. |
| Demo election (2026-12-01) | One contest: Team A, Team B and sometimes Team C, created by the Randomize election test button with US-style popularity (§7, §20). |
| Trustees (2026-12-01) | Four: the federal election office, a Team A observer, a Team B observer and an independent auditor. All four are needed to decrypt (§8.2). |
| Anonymity (2026-12-01) | Ballots are signed with a per-election **voting passkey**, not the login passkey, and the county deletes the alias→voter link when polls close (§10.1). |
| Test controls (2026-12-01, public since 2026-12-02) | A simulator acts as voters, registrars, the admin and the trustees through the **public APIs only**. Its buttons are under Manage Election → Dev options and appear whenever it answers: locally with `npm run demo`, and on the public site, where they are **open to every visitor**. Abuse is bounded by rate limits, one job at a time and caps on what can be created, never by a password (§20). |
| Site structure (2026-12-02) | Two choices: **Vote** (register, sign in, the open elections) and **Manage Election** (dev options, election admin, county registrar, election status). The county map stays on the home page (§15). |
| Automatic approval (2026-12-02) | In both demos a simulated registrar approves applications from the website within seconds and delivers the code to the applicant's own tab. Held registrations (`pending_review`) are left for a human (§20, THREAT_MODEL R-21). |
| Team | Solo (Patrick). |

## 3. Jurisdictions and topology

Since 2026-12-01 the default `config/jurisdictions.json` uses **real places around Dallas**, with
generated fake voters only. Three states, five counties each, plus federal: 19 tiers, each with its
own database.

| State (id, database, dev port) | Counties (id, dev port, FIPS) |
|---|---|
| Texas (`texas`, `vote_state_texas`, 8610) | Dallas (`dallas`, 8611, 48113), Tarrant (`tarrant`, 8612, 48439), Collin (`collin`, 8613, 48085), Denton (`denton`, 8614, 48121), Rockwall (`rockwall`, 8615, 48397) |
| Oklahoma (`oklahoma`, `vote_state_oklahoma`, 8620) | Love (`love`, 8621, 40085), Carter (`carter`, 8622, 40019), Marshall (`marshall`, 8623, 40095), Bryan (`bryan`, 8624, 40013), Choctaw (`choctaw`, 8625, 40023) |
| Arkansas (`arkansas`, `vote_state_arkansas`, 8630) | Miller (`miller`, 8631, 05091), Little River (`little-river`, 8632, 05081), Sevier (`sevier`, 8633, 05133), Hempstead (`hempstead`, 8634, 05057), Lafayette (`lafayette`, 8635, 05073) |

Federal is `federal`, `vote_federal`, port 8600, and holds every county. A county's database is
`vote_county_<id>` with `-` written as `_` (`vote_county_little_river`). The Texas counties are
the Dallas–Fort Worth core; the Oklahoma counties sit along the Red River north of Dallas; the
Arkansas counties surround Texarkana. Louisiana was left out because it has parishes, not counties.

Each county entry also carries its **FIPS code** (to find its shape on the map, §15) and an
approximate 2020 population, used only to scale the number of simulated voters (§20). The map
generator checks every FIPS code against the county's and the state's name in the map source data,
so a typo in the config cannot put Dallas County on the wrong shape (§15).

**Tests keep the old fictional topology.** The six-tier config (federal; Aurora with Pine and
Cedar; Borealis with Harbor) lives in the fixture `config/jurisdictions.test.json`, exported as
`TEST_CONFIG_PATH` from `@vs/shared/node`. Every test loads it explicitly, `npm test` also sets
`VS_CONFIG_PATH` to it for its child processes, and a hygiene test refuses test code that uses the
default config by accident. So the test suite stays as fast as before and its fixtures stay valid.
The fixture keeps the old six contests with a Skip option, plus an optional president option, so
the template code is exercised there too. Only the default config, the launcher, the website, the
demo and the simulator use the 19-tier map. The config file is `version: 2`.

Tier ids are bare (`dallas`, not `county:dallas`): key files are named `keys/<tierId>.key`, and
`:` is not allowed in Windows file names. The config also holds:
- the tier public keys;
- the dev and public origins;
- the names of the 3 test databases;
- the **trustees** (§8.2);
- the **ballot template** for the demo election (§7).

**Each tier instance is a separate service** with its own database, database roles and signing
key. Tiers **only talk over HTTP APIs**, never by reading each other's databases. For development,
one launcher (`npm run dev`) starts all 19 instances on their own ports, each as its own Node
process (about 2 GB of memory in total). That's a convenience only: no instance shares state with
another.

More databases don't make the checks harder. A vote always goes to exactly three tiers (its
county, its state and federal), and the cross-checks run per county (§11.2), so 15 counties are 15
independent three-way comparisons. The costs are operational: 19 processes, databases and signing
keys, and federal handling every county's ballots.

**Dev: one origin.** In dev the browser reaches every tier through the Vite dev server
(`localhost:5173`), which proxies:

```
/api/federal           -> :8600
/api/state/<stateId>   -> :86x0
/api/county/<countyId> -> :86xy
/sim                   -> :8700   (the simulator, §20)
```

`localhost` counts as a secure context, so WebAuthn works without TLS, and the RP ID is `localhost`.

**Public: one site, one API origin** (hosting phase, 2026-12-02).
- The website is served by Cloudflare Pages at **`https://votingsystem-61a.pages.dev`**. That
  hostname is the passkey **RP ID** for every county: `votingsystem-61a.pages.dev`. `pages.dev` is a
  public suffix, so the RP ID must be the full project hostname. A custom domain would mean a new
  RP ID, and every voter would need to enroll new passkeys.
- Pages build settings: root directory blank, build command `npm run build --workspace web`,
  output directory `web/dist`, and `NODE_VERSION=22`. The production environment also sets
  `VITE_VS_API_ORIGIN=https://<api-host>` (§15). The real hostname is never committed.
- `npm run host` (§17) runs the 19 tiers, the simulator and a **front proxy** on one server. One
  Cloudflare Tunnel hostname, the **API origin**, points at the front proxy, which maps the same
  paths as the Vite dev server:

  | Path at the API origin | Goes to |
  |---|---|
  | `/api/federal`, `/api/federal/...` | federal, prefix stripped |
  | `/api/state/<stateId>`, `/api/state/<stateId>/...` | that state, prefix and id stripped |
  | `/api/county/<countyId>`, `/api/county/<countyId>/...` | that county, prefix and id stripped |
  | `/sim`, `/sim/...` | the simulator, path unchanged (§20) |
  | `/healthz` | the front proxy's own health answer (§17) |
  | anything else, or an id not in config | 404 `not_found` |

  This replaced the earlier plan of one public hostname per tier. The browser still calls the
  three tiers **directly**, so a vote is three requests to three separate tier processes, each
  with its own database and signing key, visible in the browser's network tab. They share one
  hostname and one machine (THREAT_MODEL R-19).
- The tiers listen on `127.0.0.1` only, and peers call each other there (`VS_PEER_MODE=dev`).
  `publicUrl` in config stays null.
- The tiers, the simulator and the front proxy's own error answers allow CORS only from the
  production site origin, and the tiers verify WebAuthn with that origin and RP ID. Pages preview
  deployments are built without `VITE_VS_API_ORIGIN` and make no API calls. A copy of the site
  opened at any other address (such as a per-deployment URL) makes none either and shows "Open the
  demo at its own address" with a link to the main site.
- Every change to the production tunnel or host services needs Patrick's explicit approval (§17).

## 4. What each tier holds

| Data | County | State | Federal |
|---|---|---|---|
| Voter applications + PII | own voters | registry copy (authoritative, HAVA-style [R19]) | **no PII**, only keyed fingerprints (§5) |
| Simulated DMV records | – | yes (seeded) | – |
| Passkeys, sessions, enrollment codes (§6) | own voters and registrars | – (tables exist, unused) | election admins only |
| Election lifecycle (§7) | federal's signed records and manifest, verified and applied | same | the records and manifest it signs, trustee public keys, admin actions |
| Alias roster (alias + voting passkey public key) | own county (and the private alias→voter link, **deleted when polls close**, §10.1) | its counties | all counties |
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

Every tier-to-tier call is a signed request (§9). Each hop answers synchronously, and status also
flows back **by pull**: the county polls the state's `GET /registry/events`, and the state polls
federal's `GET /fingerprints/flags`, each with a cursor, every `REGISTRATION_SYNC_INTERVAL_MS`
(default 5 s). Applications stuck in `approved` and registrations stuck in `pending_federal` are
retried by the same loops.

1. **Apply.** On the county portal the voter enters a generated fake identity: name, date of
   birth, address in the county, a fake driver's licence number and the last 4 of a fake SSN
   (`packages/identities` generates them, including cross-state "movers" and same-name
   "namesakes" for the demo). The county answers with an application id and a status token. The
   page checks status with `GET /applications/:id/status`, sending the token in the
   `Authorization` header so it never appears in a URL.
2. **Registrar approval.** A registrar reviews the queue in the registrar portal. This stands in
   for an in-person ID check. In both demos a simulated registrar approves every application from
   the website automatically within seconds (§20), so the demo checks no identity at this step
   (THREAT_MODEL R-21). Human registrars see its decisions in the queue.
3. **DMV check, at approval.** Only on approval does the county ask the state
   `POST /dmv/verify`, so the public apply endpoint is never a DMV lookup oracle. The state compares
   the details with its seeded `dmv_records` and answers `match` or `no_match`. A `no_match`
   rejects the application (`dmv_no_match`). If the state is unreachable, approval answers 503 and
   nothing changes. A state whose DMV holds no records for that county answers 503
   `dmv_unavailable`, never `no_match`, so an unseeded DMV can't reject everyone. The state gives
   each signing county a budget of 10 `no_match` answers per 10 minutes; after that, every DMV
   check from that county gets 429 until the window ends, and the state logs an error. That stops
   a stolen county key from guessing a resident's missing details one value at a time.
4. **State registry.** On a match the county sends `POST /registry`. The state checks the county's
   signature and re-checks the DMV, then dedups within the state:
   - the same licence number is a duplicate: rejected as `already_registered`, nothing stored
     (THREAT_MODEL S11);
   - the same normalized name and date of birth with a different licence is held as
     `pending_review` (`same_name_and_dob`) and not sent to federal;
   - otherwise it assigns a random statewide voter id (16 Crockford characters, 80 bits) and the
     registration waits as `pending_federal`.
5. **Federal cross-state check.** The state computes
   `fp = HMAC-SHA256(K_states, lp("vs/fp/v1") ‖ lp(nameKey) ‖ lp(dob) ‖ lp(ssn4))`, where `nameKey`
   is the given and family name normalized (NFKC, case-folded, whitespace collapsed). `K_states` is
   a key shared by the states and **not held by federal**, so federal can't brute-force identities
   from fingerprints. The state sends `{stateId, statewideId, fp, keyCheck}` to federal:
   - If any other registration holds the same `fp` (another state, or the same state as defence in
     depth), federal flags both, and both states move them to `pending_review`
     (`cross_state_match`). This follows ERIC-style matching.
   - `keyCheck = HMAC-SHA256(K_states, lp("vs/fp-keycheck/v1"))` reveals nothing about the key.
     Federal pins the first value it sees and refuses a state that sends a different one (409
     `states_key_mismatch`). Without it, a state running with the wrong `K_states` would get
     `clear` for everyone and duplicate detection would stop silently.
   - If federal is down, the registration stays `pending_federal` and no enrollment code is issued.
   - Nothing resolves `pending_review` yet. Rosters (§10.1, built with voting) include only
     `registered` voters.
6. **Enrollment code.** Once the registration is `registered`, the registrar screen shows a
   one-time enrollment code (15-minute expiry, §6). The voter uses it to enroll their first passkey,
   which simulates doing it at the office. If federal later flags the voter, the county supersedes
   any unused code in the same transaction that moves the application to `pending_review`. In the
   demo the code reaches the applicant's own browser tab instead of arriving by mail (§15, §20).

## 6. Passkeys

- Library: `@simplewebauthn/server` 14 and `@simplewebauthn/browser` 14. RP ID = the web origin's
  host. Passkeys are discoverable (`residentKey: 'required'`), attestation is `none`, and the
  algorithms are pinned to EdDSA, ES256 and RS256.
- `userVerification: 'required'` everywhere, so a PIN or biometric is needed and an unlocked phone alone isn't enough.
- Signature counters are stored but **not** enforced, because synced passkeys report 0.
- **Ceremonies.** Every challenge is 32 random bytes, stored server-side, bound to its flow (and to
  the enrollment code or session that started it), valid for 5 minutes, and consumed before the
  response is verified. Each session and each enrollment code holds at most one open register
  challenge: asking for a new one drops the old one. A response made inside a cross-origin iframe
  (`crossOrigin: true` or a `topOrigin` in the client data) is refused, and the website sends
  `frame-ancestors 'none'` (§15), so the registrar console can't be framed and clicked through.
- **Enrollment codes:** 12 Crockford base32 characters (60 bits), shown as `XXXX-XXXX-XXXX`, stored
  only as a tagged hash. A code works once, expires after 15 minutes, and allows 5 ceremonies.
  Issuing a new code supersedes any unused one, and the registrar can re-issue an expired code.
  Enrolling doesn't log the voter in.
- **Login** is discoverable: no username. The WebAuthn `user.name` is a random non-PII label such as
  `dallas-voter-7kq2m9xd`, and the user handle is 32 random bytes, checked again at login.
- **Sessions** are opaque 32-byte bearer tokens. The browser keeps them in `sessionStorage`, never
  in cookies or `localStorage`, and the server stores only a tagged hash. They expire after
  30 minutes idle or 8 hours in total. Every request checks the session's role and county.
- **Voters** can enroll extra passkeys while logged in, up to 10 per person. That ceremony
  re-checks the session inside the transaction that stores the passkey, under the same lock
  recovery takes, so a recovery that lands mid-ceremony wins.
- **Recovery** (Should, §18, built): the voter re-proves their identity to the registrar, who
  confirms "identity re-checked". All the voter's passkeys and sessions are revoked, and a recovery
  code is issued. A voter held as `pending_review` can also be recovered, which revokes their
  passkeys, but gets no new code. Each enroll or revoke is a board entry with no PII (§13.2), so
  the per-county recovery count is public. The registrar who issued a code or ran a recovery is
  recorded in `application_events` (THREAT_MODEL R-1).
- **Registrars and election admins** also use passkeys. A county's first registrar enrolls with a
  one-time code printed by a CLI (`npm run admin:bootstrap -- --tier dallas`). An election admin
  enrolls at federal the same way (`npm run admin:bootstrap -- --tier federal`), choosing "Federal
  election office" on `/manage/enroll`. The tier must have started once, and running the CLI again adds
  another registrar or admin. State tiers have neither. Each tier's database fixes the roles it
  accepts: county migration 0101 allows voters and registrars only, and federal migration 0302
  allows admins only, with admin bootstrap codes as the only enrollment codes.
- **Rate limits** (in memory, per process, fixed windows): apply 5 per 10 minutes, application
  status 30 per 10 minutes, enrollment code 10 per 10 minutes, login 20 per minute. Since
  2026-12-02 also: election create at federal 10 per hour, and a registrar's enrollment codes and
  recoveries together 20 per 10 minutes, counted per client and again per registrar account (both
  add rows that are never deleted). A refused request gets 429 `rate_limited` with `retry-after`.
  `RATE_LIMIT_MULTIPLIER` raises every limit for simulator and e2e runs.
  - **Client classes** (2026-12-02). In dev web mode every request is keyed on its socket address.
    In production web mode a request is one of two classes, each with its own budget:
    - a **visitor**: any request that carries a `cf-connecting-ip` header. One valid address is
      the key. A header that is invalid, empty, repeated or an array puts the request in one
      shared bucket, `invalid-client-ip`, never back on the socket address. Visitor limits are
      times `RATE_LIMIT_MULTIPLIER`;
    - **local**: no `cf-connecting-ip` header and a loopback socket, which means the simulator and
      the peer tiers on the same server. The key is `local:<address>`, and the limits are times
      `LOCAL_RATE_LIMIT_MULTIPLIER` (default: the same as `RATE_LIMIT_MULTIPLIER`; `npm run host`
      forces 1000).

    The header's presence, valid or not, never grants the local budget. The front proxy (§17)
    refuses every request without exactly one valid `cf-connecting-ip`, drops the incoming
    copies and sets exactly one itself, so nothing that arrives through the tunnel can be local.
    Whoever is already on the server can reach the loopback ports directly; that is inside the
    trust boundary (THREAT_MODEL R-11, R-13). Peer endpoints have no per-client limit; the DMV
    `no_match` budget (§5) is per signing county and keeps using `RATE_LIMIT_MULTIPLIER`.
  - **Shared visitor buckets** (2026-12-02). IPv6 addresses are grouped by /64, but one home line
    often holds a /56 to /48, so a visitor can rotate keys. The routes that add rows the app can
    never delete therefore also count every visitor together in one bucket (production web mode
    only, times `RATE_LIMIT_MULTIPLIER`): apply 60 per 10 minutes per county, election create 20
    per hour, and registrar enrollment codes and recoveries 200 per 10 minutes per county. A
    request refused by either bucket counts against neither. With the visitor caps on elections
    and applications (§14, §17), this bounds address rotation: one visitor can lock others out of
    such a route for one window, but cannot fill storage or the simulator's room (THREAT_MODEL
    R-17).
- Simulated voters use `tools/virtual-authenticator`: a software P-256 authenticator that produces
  real WebAuthn registration and assertion responses. The servers run the same verification code
  for simulated and real voters.

## 7. Election lifecycle and manifest

`DRAFT → KEY_CEREMONY → OPEN → CLOSED → TALLYING → CERTIFIED`. The lifecycle is linear and
forward-only. Phase 3 built it up to CLOSED; TALLYING and CERTIFIED come with the tally (§12).

**Federal drives it, and signs every step.** An election admin (§6) runs each step on the `/manage/admin`
page. Each admin action is one transaction at federal, under an advisory lock, and records an
`election_admin_actions` row naming the admin. A state change also writes a federal-signed
**lifecycle record**, its `state_change` board entry and the `election_state` update in that same
transaction. Finalize writes the signed manifest and its board entry instead. A lifecycle record is
`{version, electionId, seq, from, to, at, manifestHash, prevRecordHash}`, signed under
`vs/sig/election-state/v1` (§9). Record *n* moves the election into the *n*-th state, and
`prevRecordHash` is the hash of record *n−1*, so one election's records form a hash chain. Records
from OPEN on carry the manifest's hash.

1. **DRAFT.** The admin creates the election. An id is never reused (409 `election_exists`), and
   old elections stay listed; the website shows the newest one by default. The title and contest
   come from the config's **ballot template**: one federal contest, *President*, with the options
   Team A, Team B and Team C. Team C is marked optional, and the create request says whether it
   runs this time. There is no Skip option, and every ballot makes **exactly one** selection
   (§8.3). (Before the 2026-12-01 redesign the demo had six contests with Skip options; the
   six-tier test fixture keeps that shape.)
   - The create request is `{electionId, includeOptional}`. `electionId` is required (the config
     has no default id any more), and `includeOptional` lists `{contestId, optionId}` references to
     optional template options, `[]` by default. An unknown, non-optional or repeated reference is
     refused with 400 `unknown_optional_option`.
   - Federal stores the choice append-only in `election_ballot_options` (migration 0303), and
     `GET /elections/:id` shows it as an unsigned `includeOptional` field. Nobody has to trust that
     field: verifiers rely only on the signed manifest (below).
2. **KEY_CEREMONY.** Each trustee runs `trustee:keygen` (§8.2) and gives the admin their public key
   file, which the admin uploads. Federal accepts one key per configured trustee (the four in
   §8.2), and only with a valid proof of knowledge bound to this election and trustee. It refuses
   an unknown trustee, a second key for the same trustee, and a public key another trustee already
   uploaded.
3. **Manifest** (still KEY_CEREMONY). The admin sets the open and close times and finalizes. That
   needs every trustee's key and a close time in the future. Federal computes `K = ΣK_i`, which
   re-checks every proof, then builds the manifest from the ballot template and the create request
   and signs it under `vs/sig/manifest/v1`. The manifest holds the election id, title, open and
   close times, the contest, one ballot style per county, the trustee keys and proofs in config
   order, the joint key `K`, and the tier public keys. It is stored append-only and published as a
   `manifest` board entry. It can't be finalized twice, and no key can be uploaded after it.
4. **OPEN.** Record 3 binds the manifest's hash. Open doesn't check the clock: intake enforces the
   manifest window (§10.3), and each tier accepts ballots only inside the window and while its own
   state is OPEN. Counties hand out aliases from now on (§10.1).
5. **CLOSED.** The admin closes the election by hand, behind a confirm dialog (the **Close
   voting** test button does the same through the admin API, §20). Tiers then reject new ballots.
   When a county applies CLOSED, it **deletes its alias→voter links for that election in the same
   transaction** (§10.1). The final reconciliation (§11) must show every county matching at all
   three tiers **before** tallying can start.
6. **TALLYING → CERTIFIED** (§12).

The **Randomize election** test button (§20) runs steps 1–4 in one click: it creates the
election (id `sim-YYYYMMDD-HHMMSS`, adding Team C about one time in three), generates and uploads
all four trustee keys, finalizes, checks the result the way the trustees would (§8.2), and only
then opens it.

**Every other tier follows by pull and verifies everything itself.** Every state and county runs a
follow loop. Every `ELECTION_SYNC_INTERVAL_MS` (default 5 s) it reads federal's public
`GET /elections` and `GET /elections/:id`, and trusts nothing it hasn't checked against the
**federal key pinned in its own config**:
- **The manifest** must be signed by that key and must equal what config says, field by field:
  the title, every county's ballot style, every tier public key, and the trustee ids in config
  order. Its contests must be **the ballot template with some subset of the optional options
  removed**: the same contests in the same order with the same fields, every required option
  present with its exact label, and nothing added (`matchTemplateContests` in `@vs/shared`). Every trustee proof must verify, and the joint key must be the sum of the
  trustee keys. The browser and the trustee CLI run the same check (`@vs/crypto/election`).
- **New records** apply only as the valid next link after the tier's own head: the next `seq`, the
  right previous hash, an allowed transition, and from OPEN on, the hash of the manifest this tier
  verified. The longest valid prefix applies in one transaction. Each record becomes the tier's
  own `state_change` board entry, carrying federal's signed record. The manifest is stored as soon
  as federal publishes it, so every board reads DRAFT, KEY_CEREMONY, manifest, OPEN, CLOSED.
- **A refused record or manifest** writes nothing and is logged as an error on every pass while it
  persists. A forged, tampered, replayed or regressing record fails the signature or the chain
  rules. A record or manifest that **does** carry federal's valid signature but differs from one
  already applied is logged as equivocation (`record_conflict`, `manifest_conflict`). Federal is
  blamed only for statements it really signed.
- A tier that was down catches up when it returns. Federal lists only its 100 newest elections, so
  a tier also fetches every election it already follows that isn't final.
- `election_state.state` is only a cache of the signed chain. If the two ever disagree, the tier
  refuses to act on either: a 500 at federal, an "apply failed" error in the loop.

Every tier answers `GET /election-status/:id` with its own view: its state, the manifest hash it
stored, and the last federal record it applied. The public `/manage/election` page fetches all 19,
checks each tier's record against the pinned key, and shows whether they match federal.

Neither Open nor the `/manage/admin` page waits for the followers or for the trustees' checks (§8.2).
They show the results, and the admin decides.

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

**Four trustees** (config `trustees`, in this order, which is the manifest's order):

| Trustee id | Who |
|---|---|
| `federal` | the federal election office |
| `team-a-observer` | an observer appointed by Team A |
| `team-b-observer` | an observer appointed by Team B |
| `auditor` | an independent auditor (in real life, for example, a court or a university) |

All four are needed to decrypt (n-of-n). The set is deliberately **not** one per office: the
government offices together hold only one share, so reading an individual ballot would need the
government, both rival teams and the auditor to cooperate. That mirrors how US elections put
observers from both parties in the counting room. Adding counties never adds trustees, so the
count doesn't get more fragile as the map grows. (Before 2026-12-01 every office was a trustee; the
six-tier test fixture still uses its six tier ids as trustees, which the code allows: trustee ids
are their own list, not tier ids.)

In test mode the local simulator (§20) generates and holds all four share files, as Patrick's
stand-in for four separate people; the federal server never holds any. It calls the trustee CLI's
own keygen code, so the files land in `trustees/sim-<electionId>/` (in the hosted demo
`host-data/trustees/` on the same server as the tiers, though no tier reads them; THREAT_MODEL
R-19). Before it opens an election it
runs the same checks as `trustee:check` (below), in code:
- the signed manifest against the pinned federal key and the config;
- each of its own four keys in the manifest (S21);
- exactly the optional options it asked for;
- none of federal's signed records binding another manifest;
- every state and county holding that same manifest (the S22 cross-check).

On any conflict, or if a tier hasn't confirmed within a timeout (60 s by default), the job fails
with `manifest_refused` and the election is left unopened at federal. Pressing Randomize again
creates a new one.

k-of-n with Pedersen DKG [R16] is Could (§18).

**The trustee CLI** (`tools/trustee`, built in Phase 3) runs on the trustee's machine, never on a
server.
- `npm run trustee:keygen -- --election <id> --trustee <trusteeId>` (or `--all` for the demo) writes
  two files to `trustees/<electionId>/` (gitignored; `--out` picks another folder):
  - `<trustee>.share.json` holds the secret `s_i` (format `vs-trustee-share/v1`). It is created
    with mode 0600 in a 0700 folder, is never overwritten, and its contents are never printed;
  - `<trustee>.pub.json` holds `{trusteeId, publicKey, pok}`, the file the admin uploads.

  The `/manage/admin` page refuses a share file uploaded by mistake.
- `npm run trustee:check -- --share <file> --federal <url>` (or `--manifest <file>`) lets a trustee
  check the finalized manifest themselves. It must pass the full verification in §7, and it must
  hold **this trustee's own key**, the one matching the secret in the share file. A federal admin who
  uploaded a key in the trustee's name is caught here (`key_substituted`).
  - The CLI also asks every state and county for its `/election-status` (always with `--federal`,
    and with `--manifest --tiers`). Each tier must hold this same manifest.
  - That second check matters because a dishonest federal can tell this unsigned CLI apart from
    the tiers' signed requests. It could show trustees one validly signed manifest and the tiers
    another. A tier holding a different manifest, or a federal record that binds one, fails with
    `manifest_equivocation`.
  - Exit codes: 0 means everything checked out. 2 means the manifest was refused. 1 means a usage
    or I/O error, or that some tier was unreachable or hadn't synced yet. Trustees should run it
    after finalize, once the tiers have synced, and before the admin opens the election.
- Decryption shares are added with the tally (§12).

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
  - `packages/crypto` supports any `L`. The config and manifest fix `L = 1`. The demo ballot has
    no Skip option, so every ballot chooses exactly one team.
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
| Tier signing key (Ed25519), one per tier instance | that tier | `keys/<tier>.key` (gitignored). The hosted demo's server holds a copy of the PC's `keys/` in its checkout (folder 0700, files 0600, owned by the service user), copied over SSH; `npm run host` never creates or changes a key (§17) | board entries, confirmations, registry records, manifests (federal) |
| Tier public keys | everyone | `config/jurisdictions.json` → pinned in the SPA build | verifying all of the above |
| Trustee share `s_i` | trustee (the simulator, in test mode) | `trustees/<electionId>/<trustee>.share.json` (gitignored); in the hosted demo `host-data/trustees/` on its server, a demonstration only (THREAT_MODEL R-19). A real trustee's share is **never on a server** | key ceremony, `trustee:check`, partial decryption |
| Voting passkey, one per voter per election | the voter's authenticator | public key in the county's roster under the alias; **never stored with the login passkeys** | signs ballots (§10.2) |
| Simulator state: simulated voters' software passkeys (exported from the virtual authenticator, secret keys included) and status tokens, the simulator's registrar and admin passkeys, popularity settings | the simulator | `sim-data/` (local demo) or `host-data/sim-data/` (hosted demo), gitignored, files mode 0600, written atomically, never printed or logged | test controls (§20) |
| Simulator counters (no secrets): `grants.json` (how many registrar and admin accounts visitors were given, counts only) and `issued-codes.json` (which applications got an enrollment code from the simulated registrar, by id and expiry only, never the code) | the simulator | the same `sim-data/` folder | the grant cap and replacing codes lost in a restart (§20) |
| `K_states` (HMAC, 32 bytes) | state tiers only | `keys/states_fp.key` (gitignored), or `STATES_FP_KEY`, which wins | cross-state fingerprints (§5) |
| DB passwords | each tier | `.env` (dev against a database host), `demo-data/secrets.json` (local demo) or `host-data/secrets.json` (hosted demo): generated, gitignored, mode 0600 | Postgres |

`npm run keys:generate` creates any missing tier keys and writes their public keys into the config.
It also creates `keys/states_fp.key` if it is missing. A state refuses to start without
`K_states`. The launcher passes `STATES_FP_KEY` to state tiers only (tested), and no federal or
county code loads the key (a source test checks federal). **Limit:** in the single-host dev layout every tier is
started with the same `keys/` directory, so a compromised federal process could read the file. The
hosted demo is the same: all 19 tiers run as one OS user with one `keys/` directory. A real
deployment gives each tier its own keys directory and OS user.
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
| `vs/sig/election-state/v1` | `JCS(record)`: federal's lifecycle records (§7) |
| `vs/sig/request/v1` | tier-to-tier requests: `lp(method) ‖ lp(path) ‖ lp(sender) ‖ lp(audience) ‖ u64(timestampMs) ‖ SHA-256(body)` |

Election hashes are tagged the same way: `SHA-256(lp(tag) ‖ JCS(value))`, with
`vs/manifest-hash/v1` for the manifest hash that records carry from OPEN on, and
`vs/election-record/v1` for the hash that links each lifecycle record to the one before it.

Tier-to-tier requests carry their signature in the `x-vs-tier`, `x-vs-timestamp` and
`x-vs-signature` headers. Receivers keep a replay cache. A request that has a body but no raw body
bytes to verify is refused (401).

## 10. Casting a vote

### 10.1 Aliases, the voting passkey and the roster
Revised 2026-12-01 so that, once polls close, nothing links a ballot to a voter.

1. **Alias.** While the election is OPEN, the first time a `registered` voter (signed in with their
   login passkey) opens their ballot (`GET /me/ballot`), the county gives them a random 128-bit
   **alias** for that election. A voter gets at most one alias per election (a unique constraint).
   Aliases are handed out on demand rather than all at Open, so voters who register during the
   election can still vote.
2. **Voting passkey.** The browser then creates a **separate passkey just for this election**
   (`POST /me/voting-key/{options,verify}`): a fresh random user handle, a `user.name` such as
   `Vote key · <election title>`, and the same RP ID and verification rules as §6. The county
   stores its public key **only in the roster, under the alias**, never in the login `passkeys`
   table, so the login records can't be matched against the roster later. If the voter loses it
   while polls are open, they sign in and make a new one; the old one is revoked.
3. **Roster.** Each change (a voting key added or revoked) is a signed `roster_entry` on the
   county's board, pushed to its state and federal with a tier-signed `POST /roster`. The voting-key
   call succeeds only once both have stored it (503 otherwise, with a retry loop as backup), so all
   three tiers can verify the voter's ballot signature **on their own** as soon as the key exists.
   Roster entries carry the alias and the key, never a name.
4. **The link.** Only the county's database links an alias to a voter, in one table that is the
   only deletable data in the system. Ballots, roster entries and board entries carry the alias
   only, and request logs leave out aliases and voting keys.
5. **Forgetting.** When a county applies CLOSED (§7), it deletes every alias→voter link for that
   election in the same transaction, and records the number deleted on its board. From then on no
   table at any tier ties a ballot to a person. Re-voting (§10.6) is why the link lives until
   close rather than being deleted right after the confirmation.

What the county still knows is **that** a voter took part (they have an alias), the same as a
poll book today. It never knows **how**: the ballot is encrypted, and only totals are ever
decrypted (§8.2, §12).

The state checks that the number of aliases in a county's roster is no more than the number of
active registered voters it holds for that county (THREAT_MODEL S14; shown as a cheating flag,
§11.4).

### 10.2 What the passkey signs
The ballot is signed by the voter's **voting passkey** (§10.1), not their login passkey.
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
3. `alias` is in the roster for `countyId`, and `credentialId` is one of its **active** voting passkeys.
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
the `tc` it computed itself. The screen updates line by line, and each line names the voter's
choice:

```
County Vote  (Dallas County)   - Team A - Confirmed   ✓  board #1042
State Vote   (State of Texas)  - Team A - Confirmed   ✓  board #2210
Federal Vote                   - Team A - Retrying…   ⟳
```

- **The choice on each line** is the browser's own record of what it just encrypted. The tiers
  can't read it. A ✓ means that tier returned a signed confirmation for **exactly this encrypted
  ballot** (the same `tc`), so all three hold the voter's sealed Team A ballot. Whether the sealed
  ballot really says Team A is what the Benaloh audit checks (§8.5). The choice lives only in the
  page's memory: it is never written to browser storage or into the receipt, and leaving the page
  forgets it.
- **Confirmed:** the signature is valid and the `tc` matches.
- **Retrying…:** no answer, or a 5xx. The browser retries with backoff while the tab is open.
- **Mismatch:** the reply has a different `tc`, or the signature is bad. Shown in red, and reported
  to the other two tiers' alert endpoint.
- "**Your vote has been confirmed across all 3 databases.**" appears **only** when all three lines are Confirmed.
- The voter can download the receipt: `tc` plus the three signed confirmations. It doesn't say
  how they voted, so it can't be used to prove that to a vote buyer.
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
ballot), the number of cast submissions, and the number of **registered voters** (the county's own
count, and the state's registry count for that county). The map shows turnout from these (§15).
Per-candidate totals stay sealed.

Built in Phase 4a as public `GET /counts` at every tier (§14). Each answer comes from one
read-only snapshot. Federal reports registered voters as `null`, because its cross-state
fingerprints carry no county (§5). The ballot fields are filled only for `?election=<id>` and read
0 until voting is built (Phase 4b).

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
- A tier learns which elections exist only from its own `election_state` and `ballots`. Every
  tier writes `election_state` as it applies federal's lifecycle records (§7), so the reconciler
  sees a new election at every tier, and a new election raises no alert (tested in e2e).

The public map page shows all three tiers' numbers side by side for each county, with alerts
(§11.4, §15).

### 11.3 Catch-up (Should)
Each tier's `ballots` row is the accepted cast request word for word, WebAuthn assertion included. If
the diff shows tier X is missing a ballot that tier Y holds, Y forwards the original request to
X's normal cast endpoint. X runs the full intake (§10.3), so forwarding confers **no extra trust**.
A *different* ballot for the same `(alias, seq)` is never fixed automatically; it is an alert for
people to look into.

### 11.4 Cheating flags (Phase 5)
The map marks a county **flagged for cheating** (red outline, with the reason and evidence) when
either check fails. Both use only public data, so anyone can recompute them.

1. **More votes than registered voters.** At any tier, the county's ballot count is higher than
   its registered voters (the state's registry count is the reference), or the county's roster
   has more aliases than that (S14). THREAT_MODEL S23.
2. **County, state and federal don't match.** Any reconciler alert for that county (§11.2): a
   missing, extra or conflicting ballot, or a totals or snapshot mismatch (S01–S03). When two tiers
   agree and the third differs, the flag names the odd one out.

The **Simulate cheating** test buttons (§20) trigger both, for example a county inserting ballots
straight into its own database, or a state database changing a stored ballot.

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

The **Count votes** test button (Phase 5, §20) runs steps 2–4 with the simulator acting as all four
trustees. The map then colours each county by its winner, and the state and federal totals are
the sums.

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

Phase 2 tables (column lists are the only columns the app role may `UPDATE`):

| Where | Table | Privileges |
|---|---|---|
| every tier (0004) | `principals` | `SELECT, INSERT`; `UPDATE (status)` |
| every tier | `passkeys` (public keys only) | `SELECT, INSERT`; `UPDATE (sign_count, last_used_at, status, revoked_at, revoke_reason, revoke_board_seq)` |
| every tier | `enrollment_codes` (hashes only) | `SELECT, INSERT`; `UPDATE (attempts, used_at, superseded_at)` |
| every tier | `sessions` (hashes only) | `SELECT, INSERT`; `UPDATE (last_seen_at, revoked_at)` |
| every tier | `webauthn_challenges` | `SELECT, INSERT, DELETE`; `UPDATE (used_at)` |
| county (0100) | `applications` | `SELECT, INSERT`; `UPDATE (status, reason, updated_at, decided_at, decided_by, statewide_id, principal_id)` |
| county | `application_events` (append-only) | `SELECT, INSERT` |
| county, state | `sync_cursors` | `SELECT, INSERT, UPDATE` |
| state (0200) | `dmv_records` | `SELECT` only; seeded by the owner role after migrations |
| state | `registrations` | `SELECT, INSERT`; `UPDATE (status, review_reason, updated_at)` |
| state | `registry_events` (append-only) | `SELECT, INSERT` |
| federal (0300) | `fingerprints` | `SELECT, INSERT`; `UPDATE (status, updated_at)` |
| federal | `fingerprint_flags` (append-only) | `SELECT, INSERT` |
| federal | `states_key_check` (one row, §5) | `SELECT, INSERT` |

The auth tables are common, and each tier type narrows the roles they accept (§6): common 0005
widens the CHECKs to include `admin` and `admin_bootstrap`, then county 0101 allows only voters and
registrars and federal 0302 allows only admins. `application_events` also records registrar
actions (`enrollment_code_issued`, `passkey_recovery`) with the acting registrar's id.

Phase 3 tables (all append-only, so the app role gets no `UPDATE`):

| Where | Table | Privileges |
|---|---|---|
| every tier (0006) | `election_records`: federal's signed lifecycle records, as signed or as applied | `SELECT, INSERT` |
| every tier | `election_manifests`: at most one signed manifest per election | `SELECT, INSERT` |
| federal (0301) | `election_trustee_keys`: uploaded trustee public keys with their proofs | `SELECT, INSERT` |
| federal | `election_admin_actions`: every admin action with the admin's principal id | `SELECT, INSERT` |

`election_records` also has a CHECK that pins the linear lifecycle (record *n* moves into the
*n*-th state) and ties the stored record's fields to its columns. A link trigger refuses a record
whose predecessor is missing (SQLSTATE `VS003`).

Voting tables (Phase 4b; the exact DDL is fixed when they are built):
- every tier: the **roster** (alias, voting-key credential id and public key, status) and the
  **ballots** and spoiled tracking codes, append-only except for a roster key's revocation fields;
- county only: the **alias→voter link** `(election, alias, voter)`, unique per voter and election.
  It is the one table where the app role gets `DELETE`, and a trigger refuses the delete unless
  this tier's `election_state` for that election is CLOSED or later. No other table holds both a
  voter id and an alias or voting key.

**Append-only.** `BEFORE UPDATE OR DELETE` row triggers and a `BEFORE TRUNCATE` statement trigger
on `ballots`, `board_entries` and the append-only tables above raise SQLSTATE `VS001`. The app role has no privilege to drop or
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

`credential_enroll` is `{countyId, role, via}`, where `via` is `enrollment_code`, `recovery_code`,
`bootstrap_code` or `session`. At federal, `countyId` is `federal` and `role` is `admin`. `credential_revoke` is `{countyId, role, reason, credentials}`: one entry per action,
giving the number of passkeys revoked. Neither carries a credential id or an alias, so the public
enrollment and recovery counts can't be linked to roster aliases (§10.1).

`state_change` is `{electionId, from, to, at, federal}`, where `federal` is federal's signed
lifecycle record, so anyone reading any tier's board can verify the step against the federal key.
`manifest` is the signed manifest itself. Neither holds any identity.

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

Built so far: common 0001–0006 (0004 auth, 0005 admin role, 0006 election lifecycle), county 0100
(registration) and 0101 (roles), state 0200 (registry), and federal 0300 (fingerprints), 0301
(elections), 0302 (admin roles) and 0303 (`election_ballot_options`, append-only: which optional
template options an election includes).

**The full schema is published** (added 2026-12-02), because nobody outside can look inside the
databases. `npm run schema:generate` builds one database of each tier type from the bootstrap plan
and the migrations on a throwaway local PostgreSQL, reads the result back from the catalog, and
writes:
- `db/schema/county.sql`, `state.sql` and `federal.sql`: the final DDL, grants and triggers;
- `docs/SCHEMA.md`: every table, function and grant, plus what each table holds and what protects
  it. The explanations live in `tools/schema/src/notes.ts`.

A test fails when the committed files no longer match the migrations, or when a table has no
explanation. The tool refuses to run when a migration adds an object it can't show yet (a view, a
type, a policy), so nothing is left out silently. Role passwords appear only as a placeholder.

## 14. API sketch

Paths are relative to the tier prefix (§3). Unless marked otherwise, endpoints require a voter
session (V), a registrar session (R), an election admin session at federal (A), or a valid tier
signature (T). The rest are public.

| Tier | Method + path | Auth | Purpose |
|---|---|---|---|
| county | `POST /applications` | – (rate-limited) | apply to register; returns the application id and a status token. 429 `rate_limited` (§6: per client, and per county for all visitors together); 409 `application_limit` once the county holds `APPLICATION_LIMIT` applications, or for a visitor of the public site `VISITOR_APPLICATION_LIMIT` (the message then says "from the website"), nothing written (built) |
| county | `GET /applications/:id/status` | status token as Bearer | application status (built) |
| county | `GET /registrar/queue` | R | submitted and recently decided applications (built) |
| county | `POST /registrar/applications/:id/{approve,reject}` | R | registrar decision; approve runs the DMV check and the registry submission (built) |
| county | `POST /registrar/applications/:id/enrollment-code` | R | issue or re-issue a voter's code; 409 if not `registered` or already enrolled; 429 `rate_limited` per client (before the session check), per registrar account and for all visitors together, a budget shared with recovery (§6) (built) |
| county | `POST /registrar/applications/:id/recovery` | R | revoke all passkeys and sessions; a code only if `registered`; 429 as for enrollment-code (built) |
| county | `GET /voter/registration` | V | the voter's own registration status (built) |
| county | `POST /passkeys/register/{options,verify}` | enrollment code or V | enroll a passkey (built) |
| county | `POST /login/{options,verify}` | – (rate-limited) | discoverable passkey login → session token (built) |
| county | `GET /session`, `POST /logout`, `GET /passkeys` | V or R | session view, logout, own passkeys (built) |
| county | `GET /me/ballot` | V | while OPEN: the voter's alias (issued on first call, §10.1), their active voting-key credential ids, next `seq`, ballot style, manifest |
| county | `POST /me/voting-key/{options,verify}` | V | create (or replace) this election's voting passkey; stored under the alias and pushed to state and federal before it answers |
| state | `POST /dmv/verify` | T (county) | DMV match; per-county `no_match` budget (built) |
| state | `POST /registry` | T (county) | submit an approved registration (built) |
| state | `GET /registry/events?after=&limit=` | T (county) | status changes for that county's applications, by cursor (built) |
| federal | `POST /fingerprints` | T (state) | cross-state duplicate check (built) |
| federal | `GET /fingerprints/flags?after=&limit=` | T (state) | duplicate flags for that state, by cursor (built) |
| federal | `POST /passkeys/register/{options,verify}`, `POST /login/{options,verify}`, `GET /session`, `POST /logout`, `GET /passkeys` | admin bootstrap code or A | election admin passkeys and sessions, the same routes as a county's (built) |
| federal | `GET /elections`, `GET /elections/:id` | – | the 100 newest elections; one election with its trustee slots, signed manifest and signed lifecycle records. Followers, the website and `trustee:check` verify everything in it (built) |
| federal | `POST /elections` | A | `{electionId, includeOptional}` → create (DRAFT); 409 `election_exists`, 400 `unknown_optional_option`. 429 `rate_limited` (10 per hour per visitor plus 20 per hour for all visitors, checked before the session, §6); 409 `election_limit` once federal holds `ELECTION_LIMIT` elections, or for a visitor of the public site once `VISITOR_ELECTION_LIMIT` elections exist whose ids don't start with `sim-`; 400 `reserved_election_id` for a visitor using a `sim-` id (reserved for the simulator). Nothing is written on a refusal (built) |
| federal | `POST /elections/:id/start-ceremony` | A | DRAFT → KEY_CEREMONY (built) |
| federal | `POST /elections/:id/trustees` | A | upload one trustee public key with its proof; 400 `invalid_trustee_key` or `unknown_trustee`, 409 `trustee_exists`, `duplicate_key` or `manifest_finalized` (built) |
| federal | `POST /elections/:id/finalize` | A | `{opensAt, closesAt}` → the signed manifest; 409 `trustees_missing` or `manifest_exists`, 400 `bad_window` (built) |
| federal | `POST /elections/:id/open`, `POST /elections/:id/close` | A | KEY_CEREMONY → OPEN (409 `manifest_missing` before finalize); OPEN → CLOSED (body `{confirm: true}`) (built) |
| all | `GET /election-status/:id` | – | this tier's own view: state, stored manifest hash, last applied federal record; all nulls for an election it doesn't know yet (built) |
| all | `POST /ballots` | ballot signature | cast (§10.3) |
| all | `POST /ballots/spoiled` | – | post an audited ballot |
| all | `GET /ballots/:tc` | – | Check my vote |
| all | `GET /reconcile?election=&county=`, `GET /reconcile/tcs?election=&county=` | – | reconciler (built, §11.2) |
| all | `POST /alerts/mismatch` | evidence: the bad signed confirmation | browser-reported mismatch (§10.4), rate-limited |
| all | `GET /health` | – | tier id and kind, database status, board seq; 503 if the database is down (built) |
| all | `GET /board?after=&limit=`, `GET /board/head` | – | public board (built). Unknown query parameters are rejected with 400 |
| all | `GET /reconcile/status`, `GET /alerts` | – | per-pair reconciler status and recorded alerts (built) |
| all | `GET /counts?election=` | – | per county in this tier's scope: registered voters (county: its own; state: its registry; federal: `null`), and with `?election=` the ballot count and submissions; format `vs-counts/v1`, rate-limited (built, §11.1) |
| all | `GET /results` | – | results after the tally |
| state, federal | `POST /roster` | T (county) | roster entries for that county |
| all | `GET /roster?election=&county=` | – | the county's roster: aliases and voting keys, no names |
| all | `POST /elections/:id/shares` | trustee proof | decryption shares |

**Limits for the hosted demo** (2026-12-02). Four optional variables bound what the open public
demo can store. Unset means no limit; `npm run host` sets them (§17):

| Variable | Tier | Value in `npm run host` | Effect |
|---|---|---|---|
| `ELECTION_LIMIT` | federal | 90 | `POST /elections` answers 409 `election_limit` once `election_state` holds this many rows. 90 stays below the 100 elections federal lists, so every election stays in the list followers read |
| `VISITOR_ELECTION_LIMIT` | federal | 20 | production web mode, visitors only: the same 409 once this many elections not made by the simulator exist, and `sim-` ids are refused (400 `reserved_election_id`). At most `ELECTION_LIMIT` |
| `APPLICATION_LIMIT` | county | 2000 | `POST /applications` answers 409 `application_limit` once the county holds this many applications. Concurrent applies may overshoot by at most the pool size |
| `VISITOR_APPLICATION_LIMIT` | county | 1800 | production web mode, visitors only: the same 409 at this count, so the rest stays free for the simulated voters (at most 130 per county). At most `APPLICATION_LIMIT` |

The checks run inside the create transaction, after the existing checks (`election_exists`,
`wrong_county`), so a refusal writes nothing. A tier refuses to start if a visitor limit is above
its total.

The simulator's own `/sim` routes are not tier routes; they are listed in §20, including the
hosting phase's `POST /sim/my-code`, `POST /sim/become-registrar` and `POST /sim/become-admin`.

## 15. Website (Vite + React SPA)

Every page carries a fixed **"SIMULATION – not a real election"** banner (built). The counties
are real places, so the site must never look like official election infrastructure. A
`#fragment` jump, such as the skip link, stops below the banner (`scroll-padding-top`).

| Page | Who | Notes |
|---|---|---|
| `/` | anyone | home page: the **county map** (built in Phase 4a) and two large choices, **Vote** and **Manage Election** (site restructure, 2026-12-02). Until voting exists the map colours each county by registered voters (the state's registry count, the county's own as a fallback). The test controls moved to `/manage/dev` |
| `/vote` | voter | two choices: **Register to vote** and **Already registered**. While this tab has an application still in progress, an alert offers "Continue registering" (built) |
| `/vote/register` | voter | the guided Register to vote flow, below (built) |
| `/vote/sign-in` | voter | passkey sign-in at the chosen county. Arriving with `notice=already-registered` repeats "It looks like you are already registered". Once signed in, the heading becomes "Your elections" and the page lists the **open elections** (below), with "You can't vote yet" if the registration is not `registered`. The registration and the passkeys (add one, see them) sit in a collapsed section. "Lost your passkey?" explains recovery through a registrar and how to play that registrar in the demo. A registrar who signs in here gets a link to the County registrar page (built) |
| `/vote/enroll` | voter | a code a registrar gave you (an enrollment or a recovery code) → passkey, then "Sign in to vote" (built) |
| ballot (Phase 4b) | voter | opened from an open election on `/vote/sign-in`: ballot → tracking code → Cast or Audit → **3-line confirmation naming the choice** (§10.4). Creates the voting passkey on first use (§10.1). Until then each open election shows a disabled "Vote in this election" button |
| `/check` | anyone with a receipt | 3-line status from `tc` |
| `/audit` | voter | shows the audited ballot's selections (§8.5) |
| `/manage` | anyone | **Manage Election**: the four sections below as cards. Every Manage Election page has a sub-navigation (Dev options, Election admin, County registrar, Election status) (built) |
| `/manage/dev` | anyone | **Dev options**: the test controls (below) |
| `/manage/admin` | election admin | passkey sign-in at federal; create, start the key ceremony, upload trustee `.pub.json` files (checked in the browser first), finalize with the voting window, open, close behind a confirm dialog (built). Tally later |
| `/manage/registrar` | registrar | queue, approve, reject, enrollment codes, recovery (built) |
| `/manage/election` | public | the election at every tier: state, manifest hash, last record, Match / Catching up / Mismatch. The browser verifies federal's manifest and records against the pinned key and re-checks each tier's record itself. Built for all 19 tiers: the map coloured by each county's sync status, plus a list grouped by state |
| `/manage/enroll` | registrar, election admin | staff enrollment: a county's code (any role) or, with "Federal election office", an election admin's code → passkey, then the registrar or admin page (built) |
| old URLs | anyone | `/register`, `/login`, `/enroll`, `/registrar`, `/election` and `/admin` replace themselves with `/vote/register`, `/vote/sign-in`, `/manage/enroll`, `/manage/registrar`, `/manage/election` and `/manage/admin`, keeping the query string. Each target is a fixed path in `web/src/lib/routes.ts`, never taken from the URL, so there is no open redirect. Any other path shows "Page not found" |
| `/dashboard` | public | folded into the map: clicking a county shows its ballot counts **at all 3 tiers side by side**, registered voters, sealed-total match ✓/✗, alerts and cheating flags (§11.4) |
| `/results` | public | folded into the map after the count: county winners as colours, county / state / federal results side by side |
| `/secured` | public | **How it's secured** (Phase 5): one plain-language section per part of the system, each tagged with its course concept (confidentiality, integrity, availability, authentication, access control, privacy, separation of duties, auditing) and linked to the test button that demonstrates it |
| `/outbox` | dev | simulated email: vote notices, enrollment letters (Should) |

**The Register to vote flow** (`/vote/register`, site restructure 2026-12-02). The flow logic is a pure
state machine in `web/src/lib/register-flow.ts`, so the node tests cover every step. Each step shows the
county's real answer, never a simulated one.
1. **Form.** The county (grouped by state) and the application. "Use a sample identity" fills it with a
   made-up person from the simulated DMV. The website's samples use DMV indexes 0–69 and simulated
   voters use 70–199, so a person never collides with a simulated voter. On the public site a notice
   says that anyone can become a registrar there and read applications, so use a sample identity and
   never enter real personal details. The form forgets the details once it is submitted.
2. **Checking.** Five progress steps, each marked done, in progress, not started, failed or on hold
   from `GET /applications/:id/status` with the status token:
   - Application received;
   - County registrar approval;
   - State registry and DMV check;
   - Federal duplicate check;
   - Registered.

   After 45 s on one status, a note says what is slow. A registrar who hasn't approved yet may not be
   set up, and the note says the visitor can approve it themselves under Manage Election. Slow state
   and federal checks are retried by themselves.
3. **Your enrollment code.** Once the status is `registered`, the page asks `POST /sim/my-code` with
   the status token it already holds (§20). It asks at once, then after 2, 3, 5, 10, 15 and 30 s. If
   no code has come by then, it stops and shows "No enrollment code yet". The visitor can:
   - ask again;
   - type a code a registrar gave them;
   - follow "Already created your passkey? Sign in". No new code is issued once a passkey exists.
4. **Create your passkey.** The page shows the code and how long it has left, and notes that in a real
   election it would arrive by mail at the registered address. The code is already filled in for
   creating the passkey. A code that no longer works offers "Get a new code".
5. **You're registered.** This step gives the passkey's entry number on the county's public board,
   which holds no personal details. It then offers "Sign in and vote".

The other outcomes:
- **`already_registered`.** The state found the same licence (§5 step 4). The page says "It looks like
  you are already registered" and opens `/vote/sign-in?county=<id>&notice=already-registered`, which
  repeats the message. It is driven only by that fixed flag. No other application's id, status, code
  or county is ever shown (THREAT_MODEL S32).
- **`dmv_no_match`.** "We couldn't match these details with the DMV record": use a sample exactly as
  it fills the form.
- **Rejected by a registrar.** The registrar's reason, and that anyone can act as a registrar in the
  demo.
- **`pending_review`.** "A county registrar must look at this one", with the reason in plain words.
  Nothing resolves a held registration yet (§5), so the page says so and suggests a new application
  with a Regular voter sample.

The status checks run 2 s apart for the first four answers, then 3 s twice, 5 s twice, 10 s ten times,
and then every 60 s. A 429 pauses them for its `retry-after`. Ten minutes take at most 26 checks, which
fits the hosted county's status limit of 30 per 10 minutes per client (§6).

**Resume.** Resume works per browser tab. The tab keeps the application's status token in
`sessionStorage`, as before (§6), plus a marker `vs.registerFlow` holding only
`{applicationId, enrolled}`. The enrollment code is kept in memory only and is never stored. A reload
continues where the flow was, and the Vote landing offers "Continue registering" while the application
is still in progress. The marker is cleared when the application is rejected, held, already
registered, or gone after a demo reset.

To continue elsewhere, the checking step offers the **status code** (the application id and status
token) with a copy button. It notes that anyone who has the code can follow the application and
collect its enrollment code, so keep it private until the passkey exists. "Continue an application"
on the form takes such a code. If the county doesn't recognise a pasted code, the page says "No
application matches this status code: check the county and the code" and keeps the code filled in. It
doesn't claim the demo was reset.

**The voter's open elections** (`/vote/sign-in`, signed in). Federal's unsigned election list only
nominates candidates: at most 10 that claim OPEN. For each one, the browser:
- fetches federal's detail;
- verifies the manifest and every lifecycle record against the pinned federal key, as
  `/manage/election` does;
- lists the election only if its *verified* records say OPEN, with its title, voting window, manifest
  hash and record count;
- adds one line on the voter's own county tier (has it open, catching up, unreachable, or disagrees
  with federal).

An election that fails the check is listed as not verified, with the reason. Each open election has a
disabled "Vote in this election" button with a note that casting a ballot is the next part being
built (Phase 4b).

**Dev options** (`/manage/dev`, the test controls). The panel appears whenever the simulator answers
(§20): locally with `npm run demo`, and on the public site when the build has an API origin (since
2026-12-02).
- **Jobs.** Randomize election and Simulate registration (built in Phase 4a). Simulate voting, Close
  voting, Count votes and Simulate cheating come later. Buttons are enabled whenever no job is
  running. "Not ready" shows as a warning, because every job runs its setup steps first, so pressing
  a button is how setup is retried.
- **Simulated registrar.** It says whether the automatic simulated registrar is on, waiting for setup
  or off. It shows the last pass and the totals since the simulator started, as counts only: approvals,
  codes issued and counties skipped. It also shows the last problem as a tier and an error code. It
  replaced the Approve pending registrations button.
- **Staff roles.** **Become a registrar** (pick a county) and **Become election admin** show the
  one-time code once, with:
  - a copy button and its expiry;
  - the next steps: `/manage/enroll`, then `/manage/registrar` or `/manage/admin`. The enroll link
    opens a new tab, and the panel says to copy the code first.

  The code is never put in a URL, storage or a log. The panel shows how many such accounts were given
  and how many remain, and that every action of one is recorded under its id.
- **On the public site.** The panel says its buttons are shared by everyone using the demo and lists
  "Limits on this shared demo".
- **Errors.** On a 429 the panel keeps the last status with a "Refresh paused" note. A simulator whose
  status fails the site's schema (an older server) shows "The simulator answered in a format this site
  does not understand", not "not answering".

**Nested paths on Pages.** The site ships no `_redirects` and no `404.html`. With neither, Cloudflare
Pages serves `index.html` for every path, and the module script loads from an absolute `/assets/...`
path, so `/vote/sign-in` and the other nested pages load directly. A test pins all three facts.

**The map** shows the three states' outlines, the 15 counties in colour and their neighbours in
grey for context, drawn as inline SVG from US Census Bureau county shapes (public domain). The
shapes are converted once by a script and committed as a generated file, so the site loads nothing
from other origins and the CSP stays as it is. While polls are open a county's colour is its
**turnout** (ballots ÷ registered voters), because per-team counts stay sealed until the count;
after the count it is the winning team. Each county is keyboard-focusable and labelled, and a
table lists the same numbers for screen readers.

How it is built (Phase 4a):
- `npm run map:generate` (`tools/map`) reads `us-atlas@3.0.1` `counties-10m.json` and checks every
  configured FIPS code against the county and state names.
- It projects the shapes with a conic equal-area projection and writes
  `web/src/map/counties.generated.ts`: the 15 counties, their direct neighbours as grey context,
  and the three state outlines. The file is about 15 KB, and a test caps it at 150 KB.
- The configured counties get an outer edge (`--map-edge`). It contrasts at least 3:1 with the
  neighbours, the state background and the "0" and "no data" fills in both themes, which a test
  checks.

`web/public/_headers` sets the Cloudflare Pages response headers: a Content-Security-Policy with
`frame-ancestors 'none'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'` and
`connect-src`, plus `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: no-referrer`. The site
is never meant to be framed, and the CSP limits what an injected script could reach.

**The API origin at build time** (hosting phase, 2026-12-02):
- The build reads `VITE_VS_API_ORIGIN` through Vite's `loadEnv`, so `web/.env*` files count too and
  the shell (the Pages build) wins. The value must be exactly an https origin: no path, query,
  credentials or trailing slash. Anything else fails the build with a message naming the variable.
  The dev server ignores it and keeps its proxy table (§3).
- With it, the site sends every tier request to `<api origin>/api/...` and the test controls to
  `<api origin>/sim/...`. Without it, the site behaves as before: tiers "not deployed" (the
  message points to `npm run demo`), and no API or `/sim` request at all.
- `connect-src 'self' https:` in `web/public/_headers` is a build-time placeholder that must
  appear exactly once. After the bundle is written, the plugin `vs-csp-connect-src` rewrites it in
  `dist/_headers` to `'self'` plus the API origin, or to `'self'` alone without one. The bundle and
  the CSP use the same validated value, so they can't disagree.
- A copy of the site opened at any address other than the production origin (a Pages
  per-deployment URL, for example) ignores the API origin, makes no API calls and shows "Open the
  demo at its own address" with a link.
- The home page's map, `/manage/election`, the test controls, the register flow (2–60 s, above)
  and the voter's open elections (every 15 s) poll only while the page is visible
  (`document.visibilityState`), in every mode; returning to the tab polls at once.

## 16. Repo layout (npm workspaces)

```
config/jurisdictions.json        states, counties (FIPS, population), ports, origins, tier public keys,
                                 trustees, ballot template; the six-tier test fixture lives beside it
packages/crypto/                 pure TS, no I/O, browser + Node; tsconfig forbids Buffer/TextEncoder/WebCrypto
  src/ledger/                    JCS, hashes, tagged Ed25519, board chain, tracking code, reconcile hashes
  src/ballot/                    ElGamal, proofs, ballot encrypt/verify/audit, tally and decryption
  src/election/                  manifest build/sign/verify, lifecycle records and chain checks
                                 (@vs/crypto/election; used by tiers, the browser and tools/trustee)
packages/shared/                 zod schemas: config, API bodies, manifest, ballot, confirmation, board
                                 entries, alerts, reconcile; Node-only helpers under @vs/shared/node
packages/identities/             deterministic fake identities (regulars, cross-state movers, namesakes)
packages/server-core/            Fastify app, env config, pg pool, migrations (+ common SQL), board store,
                                 tier identity/binding, tier request signing, signed peer client,
                                 CORS, rate limits, reconciler, BackgroundLoop; auth/ (passkeys,
                                 sessions, codes); lifecycle/ (election store, follow loop,
                                 per-tier status); later intake and catch-up
services/county/                 applications, registrar routes, sync with the state
services/state/                  DMV seed and check, registry, fingerprints, sync with federal
services/federal/                fingerprints and flags; elections/ (lifecycle admin routes)
services/launcher/               starts every tier instance in config (dev); only its CLI reads .env
                                 (the demo uses it as a library and never does)
web/                             the SPA: Vote (guided registration, sign-in and the voter's open
                                 elections, code enrollment) and Manage Election (dev options, admin,
                                 registrar, election status, staff enrollment); the county map
                                 (generated SVG shapes) and the test-controls panel
db/                              plan.ts + bootstrap.ts: emit bootstrap SQL (roles, databases, grants);
                                 schema/: the generated schema of each tier type (county, state, federal)
tools/keys/                      keys:generate (tier keys and K_states)
tools/admin/                     admin:bootstrap (first registrar's or election admin's code)
tools/e2e/                       cross-tier end-to-end tests (all six tiers in-process); exports its
                                 cluster harness as @vs/e2e/harness
tools/test-harness/              npm test: embedded throwaway Postgres + every workspace's tests;
                                 @vs/test-harness/postgres is shared with the demo
tools/trustee/                   trustee:keygen and trustee:check (built); decryption shares later
                                 (keys stay off-server)
tools/verifier/                  independent verifier (packages/crypto only)
tools/simulator/                 test-controls service (127.0.0.1:8700), run inside the demo, local or
                                 public mode: randomize, simulated registration, the automatic
                                 simulated registrar, my-code, become-registrar/admin (built); voting, close, count,
                                 cheating, scorecard later (§20). Imports no database code
tools/map/                       npm run map:generate: Census county shapes → web's generated SVG (built)
tools/schema/                    npm run schema:generate: migrations → db/schema/*.sql and docs/SCHEMA.md,
                                 read back from the PostgreSQL catalog (§13.3)
tools/demo/                      npm run demo: local embedded Postgres + all tiers + simulator + Vite;
                                 npm run host (--hosted): the same without Vite, plus the front proxy
                                 (proxy.ts), the storage guard and the hosted env (built, §17)
tools/virtual-authenticator/     software WebAuthn authenticator (built); can export and restore its
                                 credentials, so the simulator keeps voters' passkeys in sim-data/
demo-data/, sim-data/, trustees/ local state of the demo, the simulator and the trustees (gitignored)
host-data/                       the hosted demo's state: pg/, secrets.json, sim-data/, trustees/
                                 (gitignored, §17)
docs/                            this file, THREAT_MODEL.md, REFERENCES.md, SCHEMA.md (generated);
                                 the operator's runbook OPS.local.md is gitignored
```

The server plumbing (pool, transactions, advisory-locked migration runner, zod env loading, test
runner and Prettier setup) is adapted from the author's earlier Node + Postgres project.

## 17. Dev environment and database-host guardrails

**The local demo (2026-12-01).** `npm run demo` runs everything on Patrick's PC: it starts a local
embedded Postgres (the same one `npm test` uses, with its data kept in a gitignored folder between
runs), applies the real bootstrap plan for the 19 databases, creates any missing tier keys, and
starts all 19 tiers and the simulator. It never connects to the shared database host. Reasons:
- 19 databases with the bootstrap's connection limits (4 app + 2 owner each) could take about 114
  connections, too many to add next to the host's live services;
- the dev machine's uplink is slow;
- Patrick needs no host setup to record the walkthrough.

How the demo works (built in Phase 4a, `tools/demo`):
- **State.** Everything lives in gitignored folders under the repo:
  - `demo-data/pg/`: the PostgreSQL data, on `127.0.0.1:8690` (`--pg-port` or `DEMO_PG_PORT`);
  - `demo-data/secrets.json`: the generated superuser and role passwords, mode 0600;
  - `sim-data/`: the simulator's accounts and voters (§20);
  - `trustees/sim-*/`: the share files of simulated elections;
  - `keys/`: the tier keys, created if missing.
- **First run.** The first run initializes the cluster, applies the real bootstrap plan and
  migrations, and prints a ready line after about 15–20 s. Later runs reuse the data.
- **Isolation.** It never reads `.env`. From the inherited environment it strips every database
  URL, signing key, test URL, `STATES_FP_KEY`, `VS_CONFIG_PATH` and `VS_KEYS_DIR`, so nothing in
  the shell can point a tier at another database. It then forces each tier's local URLs,
  `VS_WEB_MODE=dev`, `VS_PEER_MODE=dev` and `RATE_LIMIT_MULTIPLIER=1000`, plus faster sync
  intervals that the shell may override.
- **What it starts.** In order: PostgreSQL, the 19 tiers through the launcher, the simulator on
  `127.0.0.1:8700` (`SIM_PORT`), and the Vite dev server on `localhost:5173`. `--no-web` and
  `--no-sim` skip the last two. The simulator runs in local mode (§20); since 2026-12-02 its
  my-code and become-registrar/admin routes work locally too, and since the site restructure its
  automatic simulated registrar runs in both demos.
- **Measured** (19 tiers, 2026-12-01): about 2.5 GB for the Node processes, and 0.7–1.5 GB for
  PostgreSQL.
- **Stopping.** Ctrl+C (SIGINT), SIGTERM, SIGBREAK and SIGHUP (a closed terminal) all run the
  same ordered shutdown: simulator, Vite, tiers, then PostgreSQL through `pg_ctl stop -m fast`,
  bounded at 70 s. `--stop-on-stdin-end` does the same when stdin closes, for scripted runs. If a
  run didn't stop cleanly and port 8690 is still busy, the demo names the leftover PostgreSQL
  process and how to stop it.
- **Reset.** `npm run demo -- --reset` lists what would be deleted, and `--reset --yes` deletes
  `demo-data/`, `sim-data/` and `trustees/sim-*`. Reset never starts anything, refuses while
  `postmaster.pid` exists, and never follows a link out of the repo.
- **Keep it out of file-sync folders.** These folders hold every database password, every
  simulated passkey and every trustee share, and a sync client copying a live PostgreSQL data
  folder can also break it. Don't keep `demo-data/`, `sim-data/`, `trustees/` or `keys/` in a
  folder that a file-sync client uploads.

**Hosted demo (`npm run host`).** Built 2026-12-02 (the hosting phase). `npm run host` runs
`node --import tsx tools/demo/src/main.ts --hosted` (the same as `npm run demo -- --hosted`). It
runs the whole demo on one Linux server for the public site, using the same `tools/demo` code as the
local demo. The public site then works fully: every page and every test control, as voter,
registrar and election admin.

- **What it starts**, in order:
  1. it refuses to run as root (embedded PostgreSQL refuses root too);
  2. it checks the ports: tiers 8600–8635, PostgreSQL 8690, simulator 8700 and the front proxy
     8790 (`--proxy-port` or `HOST_PROXY_PORT`; the flag wins). These are the local demo's ports,
     so the two can't run on one machine at the same time, and the port check says so;
  3. it checks the keys and never creates or changes one: every tier key must exist and match the
     public key pinned in config, and `keys/states_fp.key` must exist. Otherwise it stops and says
     to copy `keys/` from the machine whose public keys are pinned. A key file that other users
     can read gets a warning to `chmod 600` it (and `chmod 700` on `keys/`);
  4. PostgreSQL in `host-data/pg`, then the 19 tiers, then the simulator in public mode (§20),
     then the front proxy. No Vite: Cloudflare Pages serves the website;
  5. a summary (no secrets, no hostname but `127.0.0.1` and the site's origin) and one ready line,
     `[demo] ready (hosted): front proxy on http://127.0.0.1:<port>, <n> tiers, simulator in public mode`.

  Everything listens on `127.0.0.1`. Nothing needs an inbound port: the tunnel connects outbound
  and points at the front proxy.
- **State.** Everything but `keys/` lives in the gitignored `host-data/` (folder 0700): `pg/`,
  `secrets.json`, `demo.json`, `sim-data/` and `trustees/`. It is separate from `demo-data/`
  because passkeys are bound to an RP ID: dev data (`localhost`) can never sign in on the public
  site (`votingsystem-61a.pages.dev`), and the reverse. `--pg-port`, `--config` and
  `--stop-on-stdin-end` work as in the local demo; `--no-web` and `--no-sim` are refused.
- **Tier environment.** The same stripping as the local demo, then forced: `VS_WEB_MODE=production`
  (the site's origin and RP ID, CORS for it), `VS_PEER_MODE=dev` (peers on loopback),
  `LOCAL_RATE_LIMIT_MULTIPLIER=1000`, `RATE_LIMIT_MULTIPLIER=<visitor multiplier>`,
  `ELECTION_LIMIT=90`, `VISITOR_ELECTION_LIMIT=20`, `APPLICATION_LIMIT=2000` and
  `VISITOR_APPLICATION_LIMIT=1800` (§6, §14). Defaults the shell may override: `LOG_LEVEL=warn`,
  `REGISTRATION_SYNC_INTERVAL_MS=1000`, `ELECTION_SYNC_INTERVAL_MS=5000`.
- **Visitor multiplier.** `--visitor-rate-multiplier <n>` (integer 1–100, default 1) scales every
  per-visitor limit at the tiers, the front proxy's per-client budget and the simulator's
  per-client limits; the simulator's global limits stay as they are. It is for a class behind one
  NAT address.
- **What the bounds mean.** Visitors can hold at most 20 elections, filled in about 1 hour at 20
  per hour, and that never touches Randomize election's room. Randomize alone needs about 70 runs
  (about 5.8 hours at 12 per hour) to reach 90. Visitors fill at most 1800 applications per
  county at 60 per 10 minutes, about 5 hours per county (counties in parallel), while Simulate
  registration keeps working. Registrar and admin grants run out after 500 (about 8.3 hours at 60
  per hour). After that the panel says so, and the operator resets the demo.
- **The front proxy** (`tools/demo/src/proxy.ts`, port 8790) is the only door from the tunnel to
  the demo. It routes the paths in §3 and refuses everything else. Its checks, in order:
  1. method and target: GET, POST and OPTIONS only (405 `method_not_allowed`; `/healthz` is GET
     only); GET and OPTIONS carry no body (400 `bad_request`); the target is origin-form, at most
     2048 bytes, with no `#`, `\`, space or control character, and its path has no `%2e`, `%2f`
     or `%5c`, no `//`, `/./` or `/../`, and doesn't end in `/.` or `/..` (400 `bad_request`);
  2. route (404 `not_found` for any other path or an id not in config);
  3. any `Expect` header: 417 `expectation_failed`, without reading the body;
  4. exactly one valid `cf-connecting-ip` (Cloudflare's edge always sets it), else 400
     `client_ip_required`. `/healthz` needs none; without one it uses one budget key shared by all
     such checks;
  5. the per-client budget: 1200 requests per minute (times the visitor multiplier), `/healthz`
     included, else 429 `rate_limited` with `retry-after`;
  6. a POST: refused with 503 `storage_full` while storage is low (below); a `content-length`
     over the limit is 413 `payload_too_large` before anything is read; at most 64 bodies are read
     at once (503 `busy`) and 4 per client (429). The body is read completely **before** the
     request takes an upstream slot, and must arrive within 10 s (408 `request_timeout`, socket
     destroyed). Limits: 256 KiB for a tier (Fastify's `bodyLimit`), 16 KiB for `/sim`; a body
     that grows past it is cut off with 413;
  7. in flight: at most 256 requests (503 `busy`) and 32 per client (429), then forward.

  Request smuggling is closed by Node's strict parser (`insecureHTTPParser` off,
  `requireHostHeader`, no joined duplicate headers), buffered bodies re-sent upstream with an exact
  `content-length` (`transfer-encoding` is never forwarded), and no upgrades or CONNECT (the socket
  is destroyed). Only `accept`, `authorization`, `content-type`, `origin`, `user-agent`,
  `access-control-request-method` and `access-control-request-headers` are forwarded. Everything
  else is dropped, including `cookie`, `forwarded`, `x-forwarded-*`, every `cf-*` and every
  `x-vs-*` (tier signatures never pass the public door). The proxy then sets
  `host: 127.0.0.1:<upstream port>` and exactly one `cf-connecting-ip`, and never adds
  `x-forwarded-for`. From the answer it drops hop-by-hop headers and `set-cookie`, and adds
  `cache-control: no-store` and `nosniff` if missing. Its own answers are JSON
  `{ error, message? }` with the CORS headers for the site's origin only. Other limits: request
  headers 16 KiB (431), headers within 20 s, the whole request within 30 s (Node checks every
  second), keep-alive 75 s (above cloudflared's 60 s), upstream answer within 30 s (502
  `upstream_unavailable`, 504 `upstream_timeout`), 512 connections, and 64 sockets per upstream.
  A malformed request gets a bare 400, 408 or 431 and its socket is destroyed.
- **`GET /healthz`** answers a cached `vs-host-health/v1`:
  `{ status: starting | ok | degraded, tiers: { healthy, total }, simulator: ok | down | off, storage: ok | low | off, checkedAt }`,
  200 when `ok` and 503 otherwise. A background loop refreshes it every 15 s (each tier's
  `/health` and the simulator, 2 s timeout). A request never triggers a check, so it can't be used
  to make the server work. It holds no host details, ports, versions or secrets.
- **Proxy log.** Lines start with `[proxy] `. A refusal or upstream failure is
  `[proxy] <status> <code> <METHOD> <path> client=<tag>` (plus `upstream=<tier|sim>` for 502 and
  504), at most 30 lines per minute, then `[proxy] <n> more refusals not logged`. Every 10 minutes
  with traffic: `[proxy] last 10 min: <n> requests, <r> refused, <e> upstream errors, <c> clients`.
  Successful requests are not logged one by one. The client appears only as `<tag>`, the first 8
  hex characters of HMAC-SHA256 over its key with a random key per start. Never logged: bodies,
  query strings, header values, client addresses, codes and tokens. Paths are cut to 120
  characters with anything outside `[A-Za-z0-9/_.:-]` replaced by `?`.
- **Storage guard.** Every route of the open demo is rate-limited, but some tables are append-only
  by design (sessions, `application_events`, `enrollment_codes`, the boards), so a patient visitor
  could still make `host-data/` grow. Every 60 s the demo measures `host-data/` and the free space
  on its file system. Above 6 GiB of data, or under 1 GiB free, the proxy answers every POST with
  503 `storage_full` and `/healthz` says `degraded` with `storage: low`, until the operator resets
  the demo; reading still works. The log says `[demo] storage low ...` and later
  `[demo] storage ok again ...`. About 1.5 GB is normal.
- **Stopping.** SIGTERM, SIGINT, SIGBREAK and SIGHUP run the ordered shutdown: the front proxy
  (stops accepting, waits up to 10 s for requests in flight), the simulator, the tiers, then
  PostgreSQL, bounded at 70 s. A tier that exits on its own stops everything with exit 1. So does
  PostgreSQL exiting on its own, because the tiers would otherwise answer 500 for ever; only its
  FATAL- and PANIC-level lines (and a few about the server itself, such as a full disk) reach the
  log as `[postgres] ...`, never lines that can quote query values. After a crash or reboot the
  next start reuses `host-data/` and PostgreSQL recovers from its WAL.
- **Under systemd.** Run node directly (`ExecStart=<node> --import tsx tools/demo/src/main.ts --hosted`),
  not npm, so SIGTERM reaches the ordered shutdown. Use `KillMode=mixed` (SIGTERM to the main
  process only; the rest is killed only after it exits or the timeout), `TimeoutStopSec=120` and
  `Restart=on-failure`, which restarts the whole tree after an exit 1. Run it as a dedicated
  non-root **system** user that owns the checkout: systemd-logind's `RemoveIPC` removes a regular
  user's shared memory when they log out, which would break PostgreSQL. Never use
  `--stop-on-stdin-end` there (stdin is empty). The checkout needs a full `npm ci` (`tsx` is a dev
  dependency).
- **Reset.** `npm run host -- --reset` lists what would be deleted, and `--reset --yes` deletes
  `host-data/` (every election, voter, account and grant; `keys/` is untouched). It refuses while
  `host-data/pg/postmaster.pid` exists, so stop the service first. Passkeys visitors made before
  a reset stop working.
- **Updating, and the order it needs.** To update, stop the service, then `git pull --ff-only` and
  `npm ci`, then start it again. Migrations run when the tiers start. The website deploys from
  `main` on its own within minutes, but the server changes only when its operator updates it.
  When a change alters what the site and the simulator say to each other, update the server
  **first**. The site restructure is one such change: status v3, and Approve pending removed. The
  new simulator still serves the old site: it approves automatically, and the old Register page
  gets its code through `/sim/my-code`. But the new site can't use an old simulator: its Dev options
  say "The simulator answered in a format this site does not understand". So the change goes to a
  branch, the server is updated from that branch, and only then is it merged into `main`.
- **Runbook.** The operator's step-by-step setup (keys, service unit, tunnel, Pages variable,
  checks, updates) is in `docs/OPS.local.md`, which is gitignored: it names the server.

The rest of this section applies to the shared host, which neither demo uses. It covers
`npm run dev` against a database host, and the public deployment planned before the hosting phase.

The database host also runs **other live production services**, and its Postgres only listens on
localhost. Host-specific details stay in a gitignored local file, never in this public repo.

- **Bootstrap.** `npm run db:bootstrap-sql` writes two files, both gitignored:
  - `db/bootstrap.local.sql`;
  - `.env.bootstrap`, holding the generated passwords.

  Patrick runs the SQL once on the host as the postgres superuser
  (`psql -X -v ON_ERROR_STOP=1 -f …`). It creates the demo databases (19 since 2026-12-01), the 3 test databases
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
- **Bandwidth:** the redesigned ballot (one contest, 2 or 3 options with proofs, plus the
  assertion) is about 2 KB, written once per tier. Simulator runs use the local demo database, not
  the host.
- **Backups:** the `vote_*` databases are left out of the host's nightly backups (dummy data).
- **Public deployment** (tunnel hostnames, service units): every production change needs Patrick's
  explicit approval first.

## 18. Build order

Solo project; Patrick manages the timeline. Build in this order, so the walkthrough works even if the Could items never happen.

**Must (the walkthrough depends on it)**
1. Workspace skeleton, config, key generation, bootstrap SQL, server-core, launcher, migrations, health checks. **Done (Phase 1)**, including the signed board and the reconciler from item 6.
2. `packages/crypto`: ElGamal, both proofs, tracking code, decryption shares, PoK, tests (§19). **Done (Phase 1).**
3. Registration: DMV seed, apply → approve → state registry → federal fingerprints; enrollment code; passkeys (voter and registrar). **Done (Phase 2)**, including passkey recovery from the Should list.
4. Election lifecycle and manifest, trustee keygen CLI. **Done (Phase 3)**, with the trustee's
   manifest check, election admins at federal, and the `/admin` and `/election` pages.
Items 5–8 were re-planned on 2026-12-01 around the redesign (status line at the top):

5. **Phase 4a — the Dallas map and test controls. Done (2026-12-01).**
   - the 19-tier config and keys, with the six-tier fixture for tests (§3);
   - `npm run demo` on a local embedded Postgres (§17);
   - trustees as their own list of four (§8.2) and the ballot template with optional Team C (§7);
   - the simulator service with Randomize election, Simulate registration and Approve pending
     registrations, and the test-controls panel (§20). The site restructure (2026-12-02) replaced
     Approve pending registrations with the automatic simulated registrar;
   - the county map (registered voters per county) and the `/election` page for 19 tiers (§15);
   - the SIMULATION banner.
6. **Phase 4b — voting.**
   - aliases, the per-election voting passkey and the roster, and the link deleted at close (§10.1);
   - the shared intake with sealed running totals (§10.3, §11.1);
   - the three-way cast and the 3-line confirmation naming the choice (§10.4);
   - Check my vote, the Benaloh audit and re-voting (§8.5, §10.5, §10.6);
   - Simulate voting and Close voting, and turnout on the map.
7. **Phase 5 — count, flags and the scorecard.**
   - Count votes: decryption shares from the simulator acting as the four trustees, results at all
     three tiers, the certification check (§12);
   - results on the map;
   - the two cheating flags (§11.4), with the roster-size check, and the Simulate cheating buttons;
   - the attack scenarios marked Must in THREAT_MODEL, and the scorecard against mail-in with real
     sources;
   - the How it's secured page (§15).
8. (Merged into 5–7: the simulator, the dashboard and the tally.)

**Should**
- Re-voting. **Moved into Phase 4b.**
- Catch-up forwarder.
- Vote notices (outbox).
- Passkey recovery. **Done (Phase 2).**
- Roster-size check. **Moved into Phase 5** (cheating flag 1).
- Independent verifier CLI.
- The remaining attack scenarios.
- Public deployment: website on Cloudflare Pages, tier servers behind the Cloudflare Tunnel (§3, §17).
  **Done (hosting phase, 2026-12-02, before Phase 4b):** `npm run host` runs the 19 tiers, the
  simulator and a front proxy on one server behind one tunnel hostname, and the public site is the
  full demo with open test controls (§3, §17, §20).

**Could**
- In-person override.
- k-of-n DKG.
- Countersigned checkpoints.
- Recovery anomaly alerts.
- Coercion-resistance research notes (JCJ [R8]).
- Future work, report only: the same three databases backing in-person poll books.

## 19. Testing

`npm test` runs every workspace's tests with `node --test`, plus `web/test` and `tools/e2e`. After
the site restructure (2026-12-02) there are 1557 tests (1447 after the hosting phase, 1270 after
Phase 4a); 3 are skipped on
Windows (POSIX file-mode checks for key, share and sim-data files). Every test runs against the six-tier fixture (§3); only a few config tests
load the 19-tier default on purpose.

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
  - the intake rules in §10.3 one by one (with voting);
  - UPDATE, DELETE, TRUNCATE and `DISABLE TRIGGER` are refused for the app role (no privilege,
    42501). For the owner role, UPDATE, DELETE and TRUNCATE are refused by the triggers (VS001);
  - a role can't connect to another `vote_*` database;
  - hash-chain verification catches an entry edited by a superuser with triggers disabled;
  - the published schema (`db/schema/`, `docs/SCHEMA.md`) matches what the migrations build, the
    schema tool refuses an object it can't render, and its role example carries no password
    verifier (§13.3);
  - the reconciler finds missing, extra and conflicting ballots and tampered totals. It also handles
    lying, flapping and unreachable peers;
  - a dropped database connection doesn't crash the process;
  - the launcher starts all six tiers, which answer `/health`, and stops them cleanly;
  - a repo-hygiene test fails if tracked files contain host details, IP or e-mail addresses, private
    keys or `/etc` paths;
  - passkeys: wrong origin, wrong RP ID, missing UV, a cross-origin iframe, a replayed challenge and
    a used, expired or superseded code are all refused; a recovery that commits during a session
    ceremony wins; each session or code holds one open challenge;
  - rate limits, including IPv6 /64 grouping, the DMV `no_match` budget and an empty DMV
    (503, not `no_match`);
  - federal holds no `K_states`, refuses a mismatched `keyCheck`, and flags both sides of a
    duplicate;
  - election lifecycle: every federal admin route refuses a missing, garbage, voter, registrar or
    other-tier session; transitions run forward only; trustee keys without a valid proof, for an
    unknown trustee, repeated, or after finalize are refused (S15); every admin action is recorded
    with the admin's id;
  - follow loop: a record signed by another key, tampered, replayed, out of order, regressing
    (OPEN → DRAFT) or off the chain is refused, and only the valid prefix applies. A forged or
    config-mismatched manifest (title, contests, tier keys, trustees, a rogue key, a wrong joint
    key) is refused. A validly signed but different record or manifest is reported as
    equivocation, and an unsigned one is not. A tier catches up after an outage, and an election
    dropped from federal's list still propagates. A cache that disagrees with the signed chain
    stops everything;
  - trustee CLI: share files are never overwritten or printed. `trustee:check` catches a
    substituted key, a wrong joint key, a bad signature and a federal that shows trustees a
    different manifest from the tiers;
  - the website's verification marks a record verified by its hash (a forged copy of a verified
    record shows as not verified) and shows federal's unsigned state only as a claim.
- **Registration end to end** (`tools/e2e`): all six tiers run in-process over real HTTP with the
  virtual authenticator. The 11 scenarios cover the happy path (apply, approve, enroll, login, a
  second passkey), code expiry and replay, S11 (same licence), the namesake `pending_review` case,
  S10 (cross-state mover), county scope and role checks, tier-signature checks, a state or federal
  outage with recovery afterwards, passkey recovery, and a final scan that no board holds PII.
- **Election lifecycle end to end** (`tools/e2e`, 12 scenarios): admin bootstrap and passkey login
  at federal; admin route refusals; create and key ceremony; `trustee:keygen --all`; the S15 cases
  at upload; finalize, then `trustee:check` for all six trustees (a second share for the same
  trustee is caught as `key_substituted`); open with one county down, then that county catching
  up; a stub federal serving forged, mismatched and equivocating manifests and records, which every
  follower refuses; no reconciler alert for the new election; close, with every tier ending
  CLOSED under the same manifest and every board chain valid.
- **Simulator and demo (Phase 4a):**
  - the simulator e2e (`tools/simulator/test/simulator.e2e.test.ts`) runs the simulator against
    the six-tier fixture in-process: setup, Randomize, Simulate registration, the simulated
    registrar's pass approving a manual applicant whose status token then gets the code, `/counts`
    at every tier, the request gate (Host, Origin, method, JSON), `job_running`, and a rogue
    trustee upload refused;
  - the automatic simulated registrar (`tools/simulator/test/auto-approve.test.ts`, stub counties,
    site restructure):
    - it is off by default, and waits without any tier call until setup;
    - it approves only people's own applications, holds a registered-at-once code for that
      application's token only, and respects the per-pass budget;
    - a failing county (unreachable, 5xx, 429, 401, or a 403 on the queue) is skipped, backs off
      and recovers, and a refused re-login counts as the county failing;
    - a code request starts the next pass early and gets exactly one code, and a held code is
      dropped once the county shows a passkey, another code or none;
    - it never delays a job start, and two passes never overlap;
    - `close()` aborts a waiting pass, and a caller sharing another caller's registrar login stops
      on its own abort;
  - Randomize refuses to open on an equivocating federal, a tier that never confirms, or a
    conflicting signed record;
  - Simulate registration repairs its own interrupted runs: an orphan application is rejected,
    never approved as Patrick's, and a passkey the county holds but sim-data lost is recovered;
  - a source scan proves the simulator imports no database code;
  - the map generator, the map colours' WCAG contrast in both themes, the demo's argument,
    environment, reset and stop logic, and a PostgreSQL that was already stopped;
  - the full 19-tier demo was run by hand on 2026-12-01: ready in about 15 s on a fresh database,
    Randomize opened at all 19 tiers under one manifest hash, and 139 simulated voters enrolled.
- **Hosted demo (hosting phase, 2026-12-02):**
  - the front proxy (`tools/demo/test/proxy.test.ts`): routing, 404 and traversal refusals, the
    header allowlist, one `cf-connecting-ip`, chunked bodies re-framed, 413 and 417, raw-socket
    smuggling attempts, 502 and 504, the per-client budget and in-flight caps, a stalled body that
    holds no upstream slot and ends at the body deadline, a malformed request whose connection is
    closed, the capped refusal log with no query, header value, body or address in it, `/healthz`,
    and the storage guard;
  - hosted mode (`tools/demo/test/hosted.test.ts`): `host-data/`, the root refusal, keys verified
    and never created, the key-permission warning, the summary, the ports, the storage
    measurement and the PostgreSQL log filter;
  - the hosted end to end test (`tools/demo/test/hosted.e2e.test.ts`) runs the six-tier fixture,
    the simulator in public mode and the real front proxy: `/healthz`, CORS preflights for the
    production origin only, setup, Randomize and Simulate registration while one visitor is
    throttled, a visitor who registers, is approved automatically by the simulated registrar, gets
    their own code with their status token and enrolls,
    Become a registrar and Become election admin with real passkeys, proxy refusals, and no code,
    token or client address in any log;
  - grants against real tier databases (`tools/demo/test/access-grants.test.ts`);
  - rate-limit client classes and shared visitor buckets (`packages/server-core/test/rate-limit.test.ts`,
    `packages/shared/test/node-rate-limit.test.ts`), the hosted county limits
    (`services/county/test/hosted-limits.test.ts`: application limit, rotating /64s, registrar
    codes per client and per account) and the federal election limits
    (`services/federal/test/election-limit.test.ts`: the total, 10 and 20 per hour, visitors'
    share);
  - the public simulator (`tools/simulator/test/public-gate.test.ts`, `my-code.test.ts`,
    `access.test.ts`): the gate and CORS, every limit, the visitor multiplier, my-code releasing a
    code only to the right status token, the exact grant cap and a `grants.json` that fails closed,
    and replacing codes lost in a restart;
  - the website (`web/test/api-origin.test.ts`, `vite-env.test.ts`, `polling.test.ts`): the API
    origin rules, the CSP rewrite, `web/.env*` files and the shell, and polling only while
    visible; and `packages/shared/test/host-schemas.test.ts` for the health and error schemas.
- **Website structure (site restructure, 2026-12-02; all in `web/test`, no DOM):**
  - routes (`routes.test.ts`): every page path, the six old-URL redirects keeping the query, no
    open redirect (`//evil.example`, `/vote/../admin`, `/__proto__` and others), the two-item
    nav and the Manage Election sections;
  - the register flow (`register-flow.test.ts`): every reducer transition, including:
    - `already_registered` reached only from the state's answer;
    - a pasted status code the county doesn't know, kept apart from a reset;
    - the code held only in the `passkey` step;
    - the polling and code schedules (ten minutes take at most 26 status checks);
    - the progress marks and every outcome text;
    - when the resume marker is cleared;
  - storage (`storage.test.ts`): the marker holds only `{applicationId, enrolled}`, and a
    malformed one is removed;
  - the voter's elections (`voter.test.ts`): only verified OPEN elections are listed, each refusal
    in order, and the county's view;
  - code enrollment (`enroll.test.ts`) and the simulator client (`sim.test.ts`: v3 accepted, v2
    shown as a version mismatch, no request to the removed approve-pending route);
  - the SPA fallback (`spa-fallback.test.ts`): no `_redirects` or `404.html`, an absolute module
    script and the default Vite base.
- **End to end (voting, Phase 4b and 5):** tests run the simulator against the six-tier fixture
  in-process; the 19-tier map is exercised by the manual demo.
  - Simulate voting works through the public APIs only;
  - every county's ballot count and sealed totals match at all three tiers;
  - after Close, no table at any tier links an alias or voting key to a voter (S24), and voting keys
    never appear in the login `passkeys` table;
  - (Phase 5) county, state and federal results equal each other **and** the simulator's ground
    truth; all attack scenarios produce their expected outcome; `npm run scorecard` exits non-zero
    on any regression.
- **Manual:**
  - `npm run demo`, then the full button sequence on the 19-tier map;
  - the site walkthrough: Home, Vote, Register to vote with a Regular sample through to the
    passkey, the same sample again ("already registered", then sign-in), sign-in showing the open
    elections, and every Manage Election section. On 2026-12-02 the pages were checked in a real
    local demo with headless Edge screenshots, including at phone width (390 px, no sideways
    scroll), and the register flow was driven through the real API. The passkey steps need a real
    authenticator, so they are left to the manual pass;
  - `npm run host` on the server, then the same sequence on the public site (runbook checks in
    `docs/OPS.local.md`);
  - real passkeys on a phone and a laptop, including QR cross-device sign-in;
  - the 3-line screen with one tier stopped (Retrying… until it's restarted).

## 20. Simulator and test controls

Added 2026-12-01. The simulator is a **service** (`tools/simulator`, `127.0.0.1:8700`) that
stands in for many separate people: thousands of voters, each county's registrar, the federal
election admin and the four trustees. It is what the test-controls panel on the website talks to.

Built in Phase 4a: setup, Randomize election, Simulate registration and Approve pending
registrations. It runs inside the `npm run demo` process (there is no separate command). Built in
the hosting phase (2026-12-02): a public mode that runs inside `npm run host` behind the front
proxy (§17), `POST /sim/my-code`, and the Become a registrar and Become election admin controls.
Built in the site restructure (2026-12-02): the **automatic simulated registrar** (below), which
replaced Approve pending registrations, and status format `vs-sim-status/v3`.

**It has no back door.** After first-run setup it only uses the same public HTTP APIs real users
use, so every simulated registration and ballot passes the full checks, and the cheating checks are
tested for real. The simulator imports no database code at all, and a source test enforces that.
First-run setup uses the same one-time bootstrap codes a real office would (`admin:bootstrap`,
§6) to enroll the simulator's own software passkeys as the federal admin and as a registrar in
each county. The demo process creates those codes and hands them over through an in-memory
callback: they are never printed or written to disk. The Become a registrar and Become election
admin controls use a second callback of the same kind (below).

**Its state** (§9) lives in the gitignored `sim-data/` (`host-data/sim-data/` in the hosted demo),
folder 0700, files 0600, written atomically, never printed:
- `state.json`: the simulator's own passkeys and setup;
- `voters/<county>.json`: each simulated voter's status, status token and passkey;
- `elections/<id>.json`: each randomized election's popularity;
- `grants.json` (2026-12-02): how many registrar and admin accounts visitors were given, per
  county and for federal (`vs-sim-grants/v1`, counts only). Missing means zero. A file that can't
  be read fails closed: no more grants until a reset;
- `issued-codes.json` (2026-12-02): which applications the simulated registrar gave an enrollment
  code, by application id and expiry only, never the code (`vs-sim-issued-codes/v1`, at most 2000
  entries). It is written once per pass that issued a code, even when that pass then fails.

Log lines carry only ids, counts and error codes.

**Two modes** (2026-12-02). `npm run demo` runs it in **local** mode and `npm run host` in
**public** mode. In both it listens on `127.0.0.1` only. Every request passes a gate before any
body is read.

Local mode (unchanged from Phase 4a; the Vite dev server proxies `/sim` to it, §3):
1. it answers only `Host: 127.0.0.1:<port>` or `localhost:<port>`, which blocks DNS rebinding;
2. an `Origin` header, if present, must be the dev web origin;
3. only GET and POST are allowed (405 otherwise, OPTIONS included: there is no CORS);
4. a POST must carry that Origin and an `application/json` body of at most 16 KiB.

Answers never carry an `access-control-*` header, and there are no per-client limits.

Public mode (reached only through the front proxy, which rewrites `Host` to
`127.0.0.1:<port>` and sets exactly one `cf-connecting-ip`):
1. the same Host rule (403 `forbidden_host`);
2. an `Origin` header, if present, must be the production web origin (403 `forbidden_origin`);
3. OPTIONS is a CORS preflight: the production origin, `access-control-request-method` GET or
   POST, and request headers, if any, only `content-type`. Granted: 204 with
   `access-control-allow-origin`, `access-control-allow-methods: GET, POST`,
   `access-control-allow-headers: content-type`, `access-control-max-age: 600` and
   `vary: Origin`. Otherwise 403 `cors_forbidden`. Other methods: 405 `method_not_allowed`;
4. exactly one valid `cf-connecting-ip`, else 400 `client_ip_required`. Its /64 (IPv6) or address
   is the client key for the limits below;
5. a POST as in local step 4.

Every public answer first loses any `access-control-*` header. Then, only if the request's Origin
is the production origin, it gets `access-control-allow-origin`, `vary: Origin` and
`access-control-expose-headers: retry-after`, so the site can read a 429's wait. In public mode
the simulator also uses the production web identity: the `Origin` it sends to the tiers and the
RP ID of every passkey it creates. Its requests to the tiers carry no `cf-connecting-ip`, so the
tiers count it as local (§6); the one exception is my-code (below).

In both modes every answer is `no-store`, `nosniff` JSON (except a 204 preflight). Errors are
`{ error, message? }`, and a 429 carries `retry-after`. The website shows the panel whenever
`/sim/status` answers (§15).

| Route | Does |
|---|---|
| `GET /sim/status` | `vs-sim-status/v3`: mode, ready flag, setup progress, simulated voters per county, the running or last job, `codesWaiting` (how many unexpired enrollment codes are held for people's own applications; never the codes), `autoApprove` (the simulated registrar: `enabled`, `state` off / waiting_for_setup / on, the last pass and the totals, counts only), `access` (whether grants work, registrar and admin grants so far, how many remain) and `limits` (the limits in force in public mode; null in local mode) |
| `POST /sim/randomize` | starts a Randomize job (202) |
| `POST /sim/register` | `{}`, `{scale}` or `{perCounty}`: starts a Simulate registration job (202) |
| `POST /sim/my-code` | `{countyId, applicationId, statusToken}`: the applicant's own enrollment code, if one is held (200, below) |
| `POST /sim/become-registrar` | `{countyId}`: a new registrar account of that county with a one-time code (201, below) |
| `POST /sim/become-admin` | `{}`: a new federal election admin account with a one-time code (201, below) |

**Enrollment codes for people's own applications.** The automatic simulated registrar (below) holds
the codes it issues for applications it didn't create in memory only, until they expire. They never
appear in the status (only `codesWaiting`, a count) or on the panel, in either mode. The applicant's
own Register to vote flow asks `POST /sim/my-code` with the status token it already holds. The simulator asks the county
`GET /applications/<id>/status` with that token as Bearer: one try, 5 s timeout. In public mode it
sends the visitor's `cf-connecting-ip` along, so the county counts the visitor's own status
budget. Then:
- county 401 or 404, or an answer for another application or county: 404 `not_found` (an unknown
  id and a wrong token look the same, as at the county);
- county 429 in public mode: 429 `rate_limited` with the county's `retry-after`;
- unreachable, another error or an invalid answer: 503 `tier_unavailable`;
- otherwise 200 `vs-sim-my-code/v1` with the county's status, and the code with its expiry only
  if one is held for that application and county, it hasn't expired and the county says
  `registered`. The code stays held until it expires, so the applicant may reload the page;
- if the county says `registered` but no code is held, the answer has no code, and the request
  becomes a **code request**. This happens when the approval answered before the state and federal
  finished, the code expired, or a restart lost it. A code request is kept in memory only, at most
  2000 of them, each for 5 minutes. It brings the simulated registrar's next pass forward, and the
  browser's next ask gets the code.

The status token passes through and is never stored, logged or echoed. The log records only
`enrollment code released` or `enrollment code requested`, with the county. `issued-codes.json`
lets the simulated registrar replace, after a restart, exactly the codes it lost (the county still
reports them active), never a code a human registrar issued.

**The automatic simulated registrar** (site restructure, 2026-12-02). In both demos the simulator
approves applications from the website by itself, so a visitor never waits for someone to press a
button. `npm run demo` and `npm run host` turn it on; the simulator library leaves it off unless
asked. Its numbers are `SIM_AUTO_APPROVE` in `packages/shared/src/sim.ts`.
- **Passes, one at a time.** There is no pass at all while no county registrar session exists:
  setup belongs to the jobs, and the panel says "waiting for setup". The next pass comes 2 s after a
  pass that approved or issued something, hit a per-pass budget or left a code request open, and
  5 s after an idle one. A code request brings it forward, but never sooner than 0.5 s after the
  previous pass.
- **Each pass.** It works on up to 4 counties at once, each with a registrar session and not backing
  off, using the registrar sessions that setup made. For each county it:
  1. reads `GET /registrar/queue`;
  2. approves, oldest first, each `submitted` application that is a person's own: neither a
     simulated voter's application in sim-data nor one carrying a simulated identity's licence.
     When the approval registers the applicant at once, the county returns the code with it, and
     the simulator holds it;
  3. drops every held code the county no longer reports as the active one, because a passkey was
     made, another code was issued, or it expired;
  4. issues a code for each code request of that county. An unexpired code that the county reports
     active is replaced only if it is the simulator's own (recorded in `issued-codes.json`, or its
     answer was lost), never a human registrar's. An application that is no longer in the queue
     snapshot (50 recent) is still asked for, and the county refuses with 409 if it is not
     registered or already has a passkey.
- **Budgets.** Each pass makes at most 20 approvals and issues at most 20 codes. Each tier call is
  tried once, with a 10 s timeout.
- **Failures.** A failure of the whole county skips that county for the pass and backs it off,
  2 s doubling to 60 s, or the county's `retry-after` if longer. A county failure is any of:
  - any tier answer on the queue read, an unexpected 4xx included;
  - a 401, 429 or 5xx, an unreachable tier, or a lost answer on a POST;
  - a refused re-login.

  Any other 4xx on a POST backs off only that application, 10 s doubling to 10 minutes. A 404 or
  409 means it was decided elsewhere and is skipped. Only an unexpected, non-tier error fails the
  whole pass, which is retried after 60 s.
- **What it never does.** It never runs setup, never enrolls a passkey and never touches a simulated
  identity. It acts only on `submitted` applications and on code requests for `registered` ones, so
  `pending_review`, rejected, `approved` and `pending_federal` applications are never acted on.
- **It runs alongside jobs.** It never delays or refuses a job start, because pausing during
  Simulate registration (minutes on the 19-tier map) would stall visitors. This is safe for four
  reasons:
  - it never runs setup;
  - it is the only writer of the held codes and `issued-codes.json`;
  - it shares each county's registrar session with the jobs through a single-flight login: two
    calls that both get 401 cause one re-login;
  - a caller waiting on another caller's login stops as soon as its own signal aborts, so stopping
    the simulator stays bounded.
- **Logs and noise.** Its log lines carry counties, counts, HTTP statuses and error codes only.
  When idle, it reads 15 queues every 5 s. The demo's tiers log at `warn`, so those reads write no
  log lines, and a pass that did nothing logs nothing.

**Become a registrar, become election admin** (both modes). Anyone using the demo can act as a
county registrar or the federal election admin. Each request makes a **new** account at that tier
with a one-time bootstrap code, through the demo process's callback (the same mechanism as
`admin:bootstrap`, §6). The answer is 201 `vs-sim-grant/v1`:
`{role, tierId, principalId, code, expiresAt}`. The code exists only in that answer: never in the
status, a job view, a log line or a file. Every later action of the account is recorded under its
principal id by the tiers (`application_events`, `election_admin_actions`, the `credential_enroll`
board entry), and the simulator logs `access granted` with the role, the tier, the principal id
and an 8-hex client tag (HMAC-SHA256 with a per-process key; `local` in local mode). Grants run one
at a time, so the cap is exact: at most 500 registrar and admin grants per data folder (409
`grant_limit`). Unknown county: 400 `unknown_county`. No callback: 503 `grants_unavailable`. A
failed grant: 500 `internal` without the error's text (it may hold a database URL), and it is not
counted.

**Limits in public mode** (fixed windows; per client means per client key):

| What | Limit | Counted |
|---|---|---|
| `GET /sim/status`, per client | 1200 per 10 minutes | every request |
| job starts (Randomize, Simulate registration), per client | 10 per 10 minutes | only when a job starts |
| Randomize, per client | 4 per hour | only when it starts |
| Randomize, all clients | 12 per hour | only when it starts |
| grants (both kinds), per client | 5 per hour | only when granted |
| grants, all clients | 60 per hour | only when granted |
| grants ever, per data folder (both modes) | 500 | when granted |
| `POST /sim/my-code`, per client | 30 per 10 minutes | every attempt, a wrong token or bad body included |

A refused request gets 429 `rate_limited` with `retry-after`. `--visitor-rate-multiplier` (§17)
scales every per-client limit and none of the global ones, and `status.limits` shows the limits
in force. One job at a time is unchanged (409 `job_running`), and Simulate registration needs no
new cap: at most 130 simulated voters per county, ever.

**Jobs.** One job runs at a time, and a second request answers 409 `job_running`. Every job runs
the setup steps it still needs first, so pressing any button also retries a failed setup.
- Requests that create something are sent **at most once**: applications, passkey verification,
  and the election create, ceremony, trustee, finalize and open calls. They are retried only
  when the connection was refused, so the request was never sent, and the job's abort doesn't cut
  them off once they are sent. A lost answer fails the job (`tier_unreachable`, "did not answer a
  request it may have applied").
- The next press repairs what a lost answer left behind:
  - a simulated application that sim-data doesn't know is rejected as a duplicate. The simulator
    finds it in the registrar queue by its DMV identity: simulated voters use DMV indexes 70–199;
  - a voter whose passkey the county holds but sim-data never saved is re-enrolled through the
    registrar's recovery action.

| Button | What the simulator does |
|---|---|
| Randomize election | Picks the teams (Team C with probability 1/3) and a national popularity close to a real US race: Team A and Team B each drawn from 44–52%, Team C from 1–6% when it runs, normalised to 100. Each county then gets a random lean of −15 to +15 points: Team A gains half and Team B loses half, then the county's shares are normalised again. Runs create (id `sim-YYYYMMDD-HHMMSS`), key ceremony (all four trustee keys through the trustee CLI's keygen), finalize, the trustees' checks and the follower cross-check (§8.2), then open, and waits for all 18 followers. The popularity numbers stay in `sim-data/`; no tier ever sees them, and `/sim` doesn't show them either. In public mode (2026-12-02) a 13th step, "Closing the previous simulator elections", closes every earlier simulator election that federal still reports OPEN, then deletes the trustee folders (only `sim-` ids inside the trustees folder) and popularity files of those beyond the newest 5 that are no longer OPEN. A failure there is logged and skipped, never fails the job. A 409 `election_limit` from federal fails the job with `election_limit` ("the operator can reset the demo") |
| Simulate registration | Registers fake voters in every county through `/applications`, approves them as that county's registrar, and enrolls their software passkeys. The target per county is `clamp(round(population / 20 000), 20, 130)`, times an optional `scale` (0–10), or exactly `perCounty`; the six-tier fixture has no populations and defaults to 3. Pressing it again tops up to the target and resumes unfinished voters. Simulated voters live in real towns of their county with fictional streets |
| Simulate voting | Each simulated voter signs in, gets an alias, creates a voting passkey and casts one ballot to all three tiers, checking all three confirmations, exactly as the website does. Turnout per county is random (55–85%); each voter's choice is drawn from the county's popularity, so Team A usually wins but not always |
| Close voting | Closes the election through the admin API (§7) |
| Count votes (Phase 5) | Acts as the four trustees: downloads the agreed totals, posts decryption shares with proofs (§12) |
| Simulate cheating (Phase 5) | Plays a dishonest insider by writing straight into one tier's database, the attack the checks exist for: for example, stuffing ballots at a county, or changing a stored ballot at a state (§11.4, THREAT_MODEL S01, S03, S23) |

Patrick, or anyone on the public site, can also register (Vote, then Register to vote, §15) and,
once voting is built, vote at any point while the election is open, alongside the simulated voters.

**Error codes** of `/sim` added on 2026-12-02 (all `{ error, message? }`): `client_ip_required`
400, `unknown_county` 400, `cors_forbidden` 403, `not_found` 404 (my-code), `grant_limit` 409,
`rate_limited` 429, `grants_unavailable` 503 and `tier_unavailable` 503. Jobs can now also fail
with `election_limit`.

In test mode one machine holds every trustee share and every simulated voter's keys. That is a
demonstration of the mechanisms, not a real separation of power (THREAT_MODEL R-11). The hosted
demo is the same on its server, and there anyone can also hold a registrar or admin role
(THREAT_MODEL R-17 to R-19).
