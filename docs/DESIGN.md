# VotingSystem: design

Status, 2026-12-04: §18 Must items 1–4, Phase 4a, the hosting phase, the site restructure,
Phase 4b (voting), Phase 5a (two wizards, per-year registration, editable elections), Phase 5b
(the count, totals, Simulate cheating and the cheating flags) and the enrollment passphrase are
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
  - the voter's page lists the open elections;
  - the **automatic simulated registrar** replaced Approve pending registrations (§20);
  - the simulator status format is now `vs-sim-status/v3`.
- Built in Phase 4b (2026-12-03), voting (§10):
  - the alias, the per-election voting passkey and the roster at all three tiers (§10.1);
  - the shared intake with sealed running totals (§10.3, §11.1), the three-way cast with three
    signed confirmations, receipts, Check my vote and re-voting (§10.4–§10.6);
  - the Benaloh audit with a spoil signed by the voting passkey (§8.5);
  - at close, each county deletes its alias links and sets its voters' activity times to the
    close time (§10.1);
  - the ballot page, Check my vote and turnout on the map (§15), built on one client library,
    `@vs/voting-client`, that the simulator uses too (§16);
  - Simulate voting and Close voting (§20); the simulator status is `vs-sim-status/v4` at
    `/sim/status/v4`, and `/sim/status` keeps serving v3 for older sites.
- Built in Phase 5a (2026-12-03), two wizards and per-year registration:
  - the website's top menu is **Vote** and **Simulated elections** (§15). Vote is one guided
    **voting wizard** at `/vote`: register for this year (or say you're already registered), a
    simulated DMV check-in, the live checks, sign in, choose the open election, the ballot and the
    receipt. Simulated elections is the **election wizard**: a list of the simulator's elections
    with **Start next year**, a pre-filled **New election** form, and a page per election with its
    setup steps, Simulate registration and voting, Vote yourself, its turnout map and Close voting.
    The staff pages moved to **Behind the scenes**;
  - registration is **per year**: it expires every January 1st (America/Chicago), and
    re-registering renews the same account and passkeys (§5). Federal's fingerprints carry the
    year, so federal can't link one person across years (§5);
  - **Start next year**: a federal-signed demo-year record that every state and county verifies
    and follows, enabled only in `npm run demo` and `npm run host` (§7);
  - each election has its own **name and team names**, chosen at create and signed in a version 2
    manifest with the election's year (§7); voting needs a registration for that year (§10.1);
  - "Lost your passkey?" in the voting wizard, through the simulated registrar (§6, §20);
  - the simulator status is `vs-sim-status/v5` at `/sim/status/v5`; v3 and v4 stay frozen (§20).
- Built in Phase 5b (2026-12-04), the count, totals, cheating and flags:
  - **Start the count** (CLOSED → TALLYING): federal takes a fresh look at every county's three
    databases and signs a **count basis** in the same transaction as record 5. A county is counted
    from what **two of its three databases** agree on; the odd one is named and ignored, and a
    county with no two agreeing is withheld (§7, §12);
  - the trustees' decryption shares from `npm run trustee:decrypt`, uploaded by the election admin
    and verified at federal and again at every tier; signed per-county results at all three tiers
    (counted, disputed or withheld); **Certify** (TALLYING → CERTIFIED) once every agreeing tier
    published exactly federal's numbers (§8.2, §8.6, §12);
  - the totals, computed in the browser from verified results: the national popular vote, each
    state's winner, every county's three results side by side and the map coloured by the winner
    (§15);
  - **Simulate cheating**: a county stuffs or tosses ballots, a state edits stored ballots, written
    straight into that tier's database by the demo process as a dishonest insider would; a trustee
    lies in the count (§20);
  - the two **cheating flags** on the map, computed in the browser from public data (§11.4);
  - the simulator status is `vs-sim-status/v6` at `/sim/status/v6`; v5, v4 and v3 stay frozen
    (§20).
- Built 2026-12-04 after Phase 5b, website only: Simulated elections is a **step-by-step
  wizard**, one step at a time like the voting wizard, with eight steps: Create, Setup, Register
  voters, Vote, Cheat (optional), Close voting, Count and Results. Each step's mark comes from what
  the browser verified (§15).
- Built 2026-12-04, the **enrollment passphrase** (branch `passphrase`, server first, §17). In a
  real election the enrollment code arrives by mail, and before this the code alone created the
  registration's first passkey, so whoever took the letter could vote as the voter:
  - the voter chooses a **passphrase** when registering. The browser turns it into an Ed25519 key
    with Argon2id and sends the county only the public half, the salt and the parameters; the
    passphrase never leaves the device (§5, §6, §15);
  - a code issued for such a registration is a **mailed letter**: 16 characters, 14 days, and it
    enrolls only with a signature from that key over a one-time challenge from the county. Five
    wrong passphrases cancel the code, recorded in the application's events (§6);
  - every tier stores enrollment codes under a **keyed hash** (HMAC-SHA256 under a key derived
    from its own signing key), so a copy of a database can't be used to guess codes. No new key
    file or environment variable (§9);
  - registrations without a passphrase (made by older sites) keep 12-character, 15-minute codes
    that enroll with the code alone; the deployed site keeps working (§14, Compatibility);
  - the simulator's voters register a random key's public half in place of a passphrase key, a
    documented simulation shortcut (§20). The simulator status format is unchanged.
- Not built yet (after Phase 5b): the attack scenarios marked Must in THREAT_MODEL as one
  `npm run scorecard`, the scorecard against mail-in, and the How it's secured page.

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
| Demo election (2026-12-01) | One contest: Team A, Team B and sometimes Team C, created by the Randomize election test button with US-style popularity (§7, §20). Since Phase 5a (2026-12-03) the **New election** form lets anyone rename the election and the teams and set the percentages; the names are signed in the manifest, the percentages stay in the simulator (§7, §20). Federal (presidential) elections only. |
| Registration per year (2026-12-03) | Registration **expires every January 1st** at midnight US Central time (America/Chicago; all 15 counties are Central). To vote in an election a voter needs a `registered` registration for that election's year. Registering again in a new year **renews** the same county account: same passkeys, details and DMV check-in redone. Old years' rows are kept, marked by year (§5, §10.1). |
| Demo year (2026-12-03) | **Start next year** moves the whole shared demo forward one year with a **federal-signed record** that every state and county verifies against the pinned federal key, like the lifecycle records. Forward only, at most 5 years past the calendar year, only with `DEMO_YEAR_ENABLED` (on in both demos, off everywhere else). A demo reset returns to the calendar year (§7, §17). |
| Trustees (2026-12-01) | Four: the federal election office, a Team A observer, a Team B observer and an independent auditor. All four are needed to decrypt (§8.2). |
| Anonymity (2026-12-01) | Ballots are signed with a per-election **voting passkey**, not the login passkey, and the county deletes the alias→voter link when polls close (§10.1). Since Phase 4b the same close also sets the county's voter activity times to the close time (THREAT_MODEL R-24). |
| Test controls (2026-12-01, public since 2026-12-02) | A simulator acts as voters, registrars, the admin and the trustees through the **public APIs only**. Its buttons (since Phase 5a on the Simulated elections pages; before that under Manage Election → Dev options) appear whenever it answers: locally with `npm run demo`, and on the public site, where they are **open to every visitor**. Abuse is bounded by rate limits, one job at a time and caps on what can be created, never by a password (§20). |
| Site structure (2026-12-02) | Two choices: **Vote** (register, sign in, the open elections) and **Manage Election** (dev options, election admin, county registrar, election status). The county map stays on the home page (§15). Replaced in Phase 5a (next row). |
| Site structure (2026-12-03) | Two wizards in the top menu: **Vote** (one guided flow from registration to the receipt) and **Simulated elections** (the list, New election, a page per election). The staff pages (Election status, Election admin, County registrar, Staff roles) sit under **Behind the scenes**, linked from each election's page. The turnout map moved from the home page to each election's page (§15). |
| Count basis: two of three (2026-12-04) | A county whose three databases differ no longer blocks the count. Start the count compares each county's snapshot at the county, its state and federal: all three equal is **agreed**, exactly two equal is **two of three** (the third, different or not answering, is the odd tier and is ignored), anything else is **withheld** (not counted, and the page says why). Federal signs the outcome per county with the agreed sealed totals; every state and county re-checks it for its own counties (§12). |
| Enrollment passphrase (2026-12-04) | A mailed enrollment code alone no longer creates a voter's first passkey. The voter chooses a passphrase when registering; the browser derives an Ed25519 key from it (Argon2id) and sends only the public half with the application. A code issued for that registration has 16 characters, lives 14 days and enrolls only with a signature by that key over a one-time county challenge; 5 wrong passphrases cancel the code. Whether a passphrase is needed is decided by what the county stored, never by what the client sends. Codes are stored under a keyed hash at every tier. A forgotten passphrase is fixed by in-person recovery ("Lost your passkey?") with a new one. Scope: the passphrase, keyed code hashes and the longer mailed codes only (§5, §6, §9) |
| Automatic approval (2026-12-02) | In both demos a simulated registrar approves applications from the website within seconds and delivers the code to the applicant's own tab. Held registrations (`pending_review`) are left for a human (§20, THREAT_MODEL R-21). Since Phase 5a it approves at once after the applicant's simulated DMV check-in, and any other application after 20 s (§20). |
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
| Voter applications + PII (one row per person and **registration year**, Phase 5a) | own voters | registry copy (authoritative, HAVA-style [R19]) | **no PII**, only keyed fingerprints, per year (§5) |
| Demo-year records (Phase 5a, §7), `demo_year_records` | verified copies of federal's | same | the ones it signs, plus `demo_year_actions` (who started each year) |
| Election names and team names (Phase 5a, §7) | in the stored signed manifest | same | `election_ballot_labels`, and the signed manifest |
| Simulated DMV records | – | yes (seeded) | – |
| Passkeys, sessions, enrollment codes (keyed hashes), and since 2026-12-04 passphrase public keys and proof challenges (§6) | own voters and registrars | – (tables exist, unused) | election admins only |
| Election lifecycle (§7) | federal's signed records and manifest, verified and applied | same | the records and manifest it signs, trustee public keys, admin actions |
| Alias roster (alias + voting passkey public key), `roster_keys` | own county (and the private alias→voter link `alias_links`, **deleted when polls close**, and `roster_pushes`, which records the state's and federal's acknowledgements, §10.1) | its counties | all counties |
| Ballots (full encrypted ballot, every contest), `ballots`; audited tracking codes, `spoiled_ballots` | own county | its counties | all counties |
| Sealed running totals and counters per county, `totals`, `counters` | own county | each of its counties | each county |
| Public board (hash-chained, signed) | yes | yes | yes |

Every tier stores the **whole** ballot, including contests that aren't "its" contests. That's what
lets the same county's numbers be compared in three places. The roster, ballot and totals rows
were built in Phase 4b (§13.1), the per-year columns and the demo-year tables in Phase 5a.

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
   `Authorization` header so it never appears in a URL. Since Phase 5a the request also names the
   `registrationYear` it applies for (below); without it (sites built before 5a) the county uses
   its current year. The voting wizard follows the application with
   `GET /applications/:id/registration` instead (below). Since 2026-12-04 the request may also
   carry a **`passphraseKey`** `{publicKey, kdf}`: the public half of a key the voter's browser
   derived from the passphrase they chose, with its salt and Argon2id parameters (§6). The request
   schema bounds the parameters and the salt (400 `bad_request`); the county then checks that the
   public key is a canonical Ed25519 point not of small order (400 `invalid_passphrase_key`,
   nothing written) and stores it in `passphrase_keys` in the apply transaction, linked from
   `applications.passphrase_key_id`. It never sees the passphrase
   or the key's secret half. The answer is unchanged. An application without one (sites built
   before 2026-12-04, API clients) is a **legacy** registration: its codes enroll alone.
2. **Registrar approval.** A registrar reviews the queue in the registrar portal. This stands in
   for an in-person ID check. In both demos a simulated registrar approves every application from
   the website automatically within seconds (§20), so the demo checks no identity at this step
   (THREAT_MODEL R-21). Human registrars see its decisions in the queue. Since Phase 5a the voting
   wizard makes the ID check a visible step, **"DMV check-in (simulated)"**: the page tells the
   simulator `POST /sim/check-in` with the status token it holds, and the simulated registrar
   approves a checked-in application at once (any other after 20 s, §20). It is theatre: it proves
   only that the browser holds the status token, not who the person is.
3. **DMV check, at approval.** Only on approval does the county ask the state
   `POST /dmv/verify`, so the public apply endpoint is never a DMV lookup oracle. The state compares
   the details with its seeded `dmv_records` and answers `match` or `no_match`. A `no_match`
   rejects the application (`dmv_no_match`). If the state is unreachable, approval answers 503 and
   nothing changes. A state whose DMV holds no records for that county answers 503
   `dmv_unavailable`, never `no_match`, so an unseeded DMV can't reject everyone. The state gives
   each signing county a budget of 10 `no_match` answers per 10 minutes; after that, every DMV
   check from that county gets 429 until the window ends, and the state logs an error. That stops
   a stolen county key from guessing a resident's missing details one value at a time.
4. **State registry.** On a match the county sends `POST /registry` (since Phase 5a with the
   application's `registrationYear`). The state checks the county's signature and re-checks the
   DMV, then dedups within the state **and the year** (Phase 5a):
   - the same licence number in the same year is a duplicate: rejected as `already_registered`,
     nothing stored (THREAT_MODEL S11). The same licence in another year is allowed: that is a
     renewal;
   - the same normalized name and date of birth with a different licence in the same year is held
     as `pending_review` (`same_name_and_dob`) and not sent to federal;
   - otherwise it assigns a random statewide voter id (16 Crockford characters, 80 bits), a new one
     every year, and the registration waits as `pending_federal`.
5. **Federal cross-state check.** The state computes
   `fp = HMAC-SHA256(K_states, lp("vs/fp/v1") ‖ lp(nameKey) ‖ lp(dob) ‖ lp(ssn4))` for a 2026
   registration, and
   `fp = HMAC-SHA256(K_states, lp("vs/fp/v2") ‖ lp(year) ‖ lp(nameKey) ‖ lp(dob) ‖ lp(ssn4))` for
   every other year (Phase 5a; `year` is the decimal text). 2026 keeps the old layout, so 2026
   registrations made before and after the update still match each other. `nameKey`
   is the given and family name normalized (NFKC, case-folded, whitespace collapsed). `K_states` is
   a key shared by the states and **not held by federal**, so federal can't brute-force identities
   from fingerprints. The state sends `{stateId, statewideId, fp, keyCheck, registrationYear}` to
   federal:
   - If any other registration **of the same year** holds the same `fp` (another state, or the
     same state as defence in depth), federal flags both, and both states move them to
     `pending_review` (`cross_state_match`). This follows ERIC-style matching. Federal matches only
     within one year (`WHERE registration_year = $year AND fp = $fp`) and the year is in the HMAC
     input, so one person's fingerprints of different years differ and never match: **federal
     can't link a person's registrations across years** (THREAT_MODEL S43). A re-send of the same
     statewide id with a different `fp` or year is 409 `fingerprint_conflict`.
   - `keyCheck = HMAC-SHA256(K_states, lp("vs/fp-keycheck/v1"))` reveals nothing about the key.
     Federal pins the first value it sees and refuses a state that sends a different one (409
     `states_key_mismatch`). Without it, a state running with the wrong `K_states` would get
     `clear` for everyone and duplicate detection would stop silently.
   - If federal is down, the registration stays `pending_federal` and no enrollment code is issued.
   - Nothing resolves `pending_review` yet. Only a voter `registered` **for the election's year**
     gets an alias or a voting passkey (§10.1; 403 `not_registered` otherwise). A voter held after
     making a voting passkey keeps it for that election; revoking it then is not built.
6. **Enrollment code.** Once the registration is `registered`, the registrar screen shows a
   one-time enrollment code (§6). The voter uses it to enroll their first passkey. In a real
   election the code is **mailed** to the registered address. Since 2026-12-04:
   - a registration with a passphrase key gets a **16-character code that lives 14 days** (a
     mailed letter) and enrolls only together with a proof of that passphrase (§6). The registrar
     never handles the passphrase;
   - a legacy registration (no key) keeps the **12-character, 15-minute** code that enrolls with
     the code alone, which simulates doing it at the office.

   If federal later flags the voter, the county supersedes any unused code (long codes included)
   in the same transaction that moves the application to `pending_review`. In the demo the code
   reaches the applicant's own browser tab instead of arriving by mail (§15, §20). A renewal that
   kept its passkeys gets no code (below).

**Registration per year** (Phase 5a, 2026-12-03). Registration expires every January 1st at
midnight US Central time (America/Chicago, 06:00 UTC, since January is always CST; all 15 counties
are Central). Each application, state registration and federal fingerprint belongs to one
**registration year**. To vote in an election the voter needs a `registered` registration for
**that election's year**, which is in its signed manifest (§7, §10.1). Old years' rows are kept,
marked by year; nothing is purged. Migrations county 0104, state 0201 and federal 0304 make every
row that existed before Phase 5a a 2026 row, and every existing election counts as a 2026 election
(its version 1 manifest), so the live demo keeps working without a reset (§13.1).

**A tier's current year** is `max(calendar year in America/Chicago, the newest federal-signed
year record this tier verified and stored)` (§7, "Start next year"). With `DEMO_YEAR_ENABLED` off
a tier ignores every stored record, and its current year is the calendar year.

**The year on every hop, and stale years.** The tier that creates a row is always the one that
checks its year, so a tier that hasn't yet seen federal's newest year record never creates a row
for a stale year:

| Where | A future year (this tier hasn't reached it yet) | A passed year |
|---|---|---|
| county `POST /applications` (`registrationYear`, default the county's current year) | 503 `year_not_current` (retryable; the follow loop applies the record within seconds) | 409 `registration_year_passed` |
| county approve (registrar or simulator) | 503 `year_not_current` | the application is rejected `registration_year_passed`, recorded under the registrar, with no state call |
| state `POST /registry` | 503 `year_not_current`: the county keeps it `approved`, and its sync loop re-submits | rejected `registration_year_passed`, no DMV call, nothing stored. Exception: a re-send of an application the state already stored for that year is answered as stored, so a lost answer can still complete |
| federal `POST /fingerprints` | 503 `year_not_current` (the state keeps it `pending_federal` and retries) | accepted: matching is per year, so it is harmless |

An `approved` application whose year passed before the state stored it comes back rejected
`registration_year_passed` through the county's sync loop. `registration_year_passed` is a new
rejection reason (county DB CHECK and `ApplicationReasonSchema`, and the state's answers).

**Renewal.** Registering again in a new year **renews the same county account**: same principal,
same login passkeys. The voter redoes the details and the DMV check-in. When the state's answer
makes an application without an account `registered` or `pending_review`, the county links it, in
the same update, to the account of its newest earlier-year application **in this county** with the
same licence number. The cases:
- the old account has an active passkey: **renewed**, no code; the voter signs in with the
  passkey they already have;
- the old account has no active passkey: linked, and the code comes through the normal code
  request;
- the older application was rejected (it has no account): nothing to renew, a new account;
- the older account's last application is `pending_review`: linked anyway (one account per person
  per county), and the new year is checked afresh by the state;
- another county's account is never linked: the match runs in this county's database only. A
  person who moved counties starts a new account there.

**Which passphrase a code needs** (2026-12-04). A voter code is bound to the passphrase key of the
account's **newest `registered` application** (newest year, then newest submission); only when
none is `registered`, the newest application of any status. With no account yet, the
application's own key. So a renewed account without a passkey gets a code that needs the renewal's
passphrase once the renewal is registered, while a renewal held for review (`pending_review`:
federal flagged it, perhaps an impostor's) never decides which passphrase the voter's letters
need. If the deciding application has no key, the code is a legacy one and enrolls alone, even if
an older application had a key (THREAT_MODEL R-31). "Lost your passkey?" is the exception: its
code needs the new passphrase chosen for that recovery (§6).

An account can hold at most one application per year (`UNIQUE (principal_id, registration_year)`).
If the account somehow already holds the year (the state's per-year licence check makes that
impossible), the county doesn't link it and logs an error.

**Already registered.** Applying again in the same year with the same details is found **at the
state**, after the DMV match, by the per-year licence check (`already_registered`), exactly as
before (S32); never at apply. The voting wizard then says "You are already registered for <year>"
and goes to sign-in.

**Two views without PII** (Phase 5a):
- `GET /applications/:id/registration` (status token as Bearer; the same rate budget as
  `/status`): `vs-application-registration/v1`, the application's year, status and reason, and,
  once it is `registered` or `pending_review`, whether its account is `new` or a `renewal` and
  whether that account has a passkey. The voting wizard uses it to tell "renewed: sign in with your
  passkey" from "new: here is your code";
- `GET /voter/registrations` (voter session): `vs-voter-registrations/v1`, the county's current
  year and every application of this account (at most 20, newest year first: year, status,
  reason, statewide id). The wizard uses it to decide which open elections the voter can vote in.

`GET /voter/registration` still answers the newest application in its old shape.

**The browser's year.** The voting wizard registers for `max(federal's reported calendarYear,
the newest federal-signed year record verified in this browser)`, never the device clock: a
device a few minutes off around January 1st would otherwise apply for a year the county has
closed or not reached. Trusting federal's calendar claim is harmless, because the county checks
the year itself. The wizard reads it again every 30 s while visible, and at once on a
`registration_year_passed` (or an application whose year passed): then it moves to at least the
passed year + 1, so it never offers to register again for the year that just ended.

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
- **Enrollment codes:** Crockford base32, stored only as a hash. A code works once, allows 5
  WebAuthn ceremonies (`attempts`, which counts ceremonies started and failed verifications, as
  before), and is superseded when a new one is issued; the registrar can re-issue an expired code.
  Enrolling doesn't log the voter in. Two kinds since 2026-12-04:
  - **12 characters** (60 bits, `XXXX-XXXX-XXXX`), 15 minutes: staff codes (registrar, admin,
    bootstrap) and voter codes of a legacy registration (no passphrase key), which enroll with the
    code alone;
  - **16 characters** (80 bits, `XXXX-XXXX-XXXX-XXXX`), 14 days (`MAILED_CODE_TTL_MS`, fixed, not
    an environment variable): voter codes (`initial` or `recovery`) bound to a passphrase key
    (`enrollment_codes.passphrase_key_id`), a mailed letter. Such a code enrolls only with a
    passphrase proof (below).

  Parsers accept both lengths (13–15 and 17 or more characters are refused). Whether a code needs
  a passphrase is decided only by its stored row, never by the client.

  **Keyed code hashes.** A code's stored hash has a version (`code_hash_version`):
  - **v1**, every code issued before 2026-12-04: `SHA-256(lp("vs/enrollment-code/v1") ‖ code)`,
    12 characters only;
  - **v2**, every code issued since, at every tier, staff and bootstrap codes included:
    `HMAC-SHA256(K_code, lp("vs/enrollment-code/v2") ‖ code)`, where `K_code` is derived from the
    tier's own signing key (§9) and is never in the database.

  The column defaults to 1, so a row that doesn't say is the legacy hash; the app always writes 2.
  A typed code is looked up as v2, or as v1 only when it has 12 characters (a 16-character code is
  never looked up as v1). So codes in flight at the deploy keep working until used or expired, and
  a copy of a database alone can't be used to test guesses against the stored hashes
  (THREAT_MODEL S53).
- **The enrollment passphrase** (2026-12-04). A registration made with a passphrase key needs **the
  code plus a proof of the passphrase** to create its first login passkey. The passphrase never
  leaves the voter's device: it only unlocks a key that signs a one-time challenge.
  - **Rules** (`@vs/shared` `passphrase.ts`), on the normalized form: NFKC, trimmed, inner
    whitespace collapsed to one space, case kept. In order, the first hit wins: empty ("Choose a
    passphrase."); more than 200 code points ("Use at most 200 characters."); fewer than 12 code
    points **and** fewer than 3 words of 3 or more code points ("Use at least 12 characters, or at
    least 3 words of 3 or more letters each."); equal to the given name, the family name or either
    order of both, compared lower-cased without spaces, hyphens, apostrophes, dots or commas
    ("Don't use your name as your passphrase."). A confirm field compares the normalized forms. A
    strength line (too short, okay, good, strong) is a hint and never blocks.
  - **The key.** `seed = Argon2id(lp("vs/passphrase-kdf/v1") ‖ lp(normalized passphrase), salt,
    m = 32 MiB, t = 3, p = 1, 32 bytes, version 0x13)` (RFC 9106), with a random 16-byte salt; the
    seed is used directly as an Ed25519 secret key (RFC 8032) and zeroed after use. The website
    always uses exactly these parameters (`PASSPHRASE_KDF`); it took about 0.6 s in desktop Edge.
    The county can't check that a client ran them, so it accepts parameters only within bounds
    (`PASSPHRASE_KDF_BOUNDS`): `argon2id` version 19, memory 19 456–65 536 KiB, 2–8 iterations,
    parallelism 1. The lower bounds are the OWASP minimum, so a client can't register a trivially
    cheap key; the upper bounds stop a county, or a forged answer, from making a browser allocate
    or spin for long. Only `@noble/hashes` and `@noble/curves` are used (`@vs/crypto/passphrase`).
  - **The challenge.** `POST /passkeys/register/passphrase-challenge {enrollmentCode}` (every tier
    with auth). Under the same locks and checks as the code options (principal, then the code: an
    unknown, used, superseded, cancelled or expired code, or one out of attempts, is 400
    `invalid_code`):
    - a code with no key answers `{format: "vs-passphrase-challenge/v1", countyId,
      passphraseRequired: false}` and writes nothing;
    - a code with a key answers `passphraseRequired: true` with a `challengeId` (a UUID), 32 random
      bytes `challenge`, `expiresAt` (120 s) and the key's `kdf` with its salt. The challenge is
      stored only as `SHA-256(lp("vs/enroll-proof-challenge/v1") ‖ challenge)`, single use, bound
      to that code, at most one open per code (asking again drops the open one), and challenges
      expired over an hour ago are deleted. The salt leaves the county only here, only to the
      holder of a valid, usable code.
  - **The proof.** The browser re-derives the seed from the passphrase and the county's salt and
    parameters, and signs with the tag `vs/sig/enroll-proof/v1` (§9):

    ```
    codeBinding = SHA-256(lp("vs/enroll-proof-code/v1") ‖ canonicalCode)
    payload     = lp(countyId) ‖ lp("passkey-enrollment") ‖ lp(challengeId) ‖ challenge (32 bytes)
                  ‖ u64be(expiresAt in ms) ‖ codeBinding (32 bytes)
    signature   = Ed25519(seed, lp("vs/sig/enroll-proof/v1") ‖ payload)
    ```

    `canonicalCode` is the code's 12 or 16 characters without hyphens; `countyId` is the tier that
    issued the challenge. It then sends `POST /passkeys/register/options {enrollmentCode,
    passphraseProof: {challengeId, challenge, signature}}`.
  - **Where it is verified.** In the options route's one transaction, under the code row lock,
    before any WebAuthn challenge exists for the code. In order: 400 `invalid_code`; 400
    `passphrase_required` if the stored code has a key and the body has no proof (nothing
    written); 409 `too_many_passkeys`; the proof challenge is spent (marked used whatever happens
    next): unknown, of another code (that row is not touched), used, expired or with other bytes →
    400 `passphrase_challenge_invalid`, committed, **not** counted as a wrong passphrase; then the
    signature is verified (strict RFC 8032) against the stored public key with the county's own id,
    the stored expiry and the code. A wrong signature → `proof_failures + 1` (one statement, under
    the lock), committed, then 400 `passphrase_mismatch` with exactly "That passphrase does not
    match this code", the same answer every time, the fifth included, never saying what failed. A
    right one → the WebAuthn options as before. The transaction returns its outcome and the route
    answers only after the commit, because a throw would roll back the spent challenge and the
    count. `POST /passkeys/register/verify` is unchanged: a WebAuthn challenge bound to a passphrase
    code can exist only after a verified proof (a test pins it). A code without a key ignores any
    proof it is sent.
  - **Wrong passphrases and cancellation.** `proof_failures` counts wrong proofs only (`attempts` is
    untouched by them, so a typo doesn't spend ceremonies). The fifth wrong proof sets
    `superseded_at` in the same statement: the code is **cancelled**, and the next request with it
    is `invalid_code`. A cancelled code needs a new one from the registrar (in the demo the
    simulated registrar issues one on the next code request, §20). The county records the
    cancellation as an `application_events` row `enrollment_code_cancelled`, actor `county`, reason
    `passphrase_failures`, no registrar and no secret, on the application that owns the key (for a
    "Lost your passkey?" code, the recovery application). The auth layer calls this county hook
    (`AuthHooks.onEnrollmentCodeCancelled`) inside a **savepoint**: if it fails, the count and the
    cancellation still commit, the answer is still `passphrase_mismatch`, and an error line without
    secrets is logged; the county's own "cancelled" log line is written only after the commit.
    Federal passes no hook. Logs carry counts and roles only, never a code, challenge, signature,
    salt or key.
  - **Concurrency.** The lock order everywhere is: principal, then its code, then the code's proof
    challenge, then the WebAuthn challenges and the board. The code row lock serializes every proof
    of one code, so `proof_failures` is incremented under it and capped at 5 by its CHECK; two
    requests with the same proof find the challenge used the second time. A registrar issuing a
    new code takes the principal lock first, so it never interleaves. The county's application
    locks are `FOR NO KEY UPDATE` (the registrar actions, the sync loop and recover-account's
    match), so the cancellation event's foreign-key check (`KEY SHARE`) never waits on them.
  - **Forward only.** A trigger on `enrollment_codes` (`VS007`, for the app and the owner role
    alike) refuses any update that lowers `attempts` or `proof_failures`, or changes `used_at` or
    `superseded_at` once set, so a compromised app can't reset a count or revive a used, superseded
    or cancelled code (§13.1).
  - **Old pages.** The deployed site can't show a 16-character code, so the county answers one
    only to a request that says `acceptLongCodes: true` (§14). Without it, approve issues no code
    and creates no account for a registration with a key (a later code request does), and
    enrollment-code, recovery and recover-account answer 409 `long_code_not_accepted` before
    writing anything.
- **Login** is discoverable: no username. The WebAuthn `user.name` is a random non-PII label such as
  `dallas-voter-7kq2m9xd`, and the user handle is 32 random bytes, checked again at login.
- **Sessions** are opaque 32-byte bearer tokens. The browser keeps them in `sessionStorage`, never
  in cookies or `localStorage`, and the server stores only a tagged hash. They expire after
  30 minutes idle or 8 hours in total. Every request checks the session's role and county.
- **Voters** can enroll extra passkeys while logged in, up to 10 per person. That ceremony
  re-checks the session inside the transaction that stores the passkey, under the same lock
  recovery takes, so a recovery that lands mid-ceremony wins.
- **Voting passkeys** (Phase 4b, §10.1) follow the same rules: discoverable, UV required, the same
  algorithms and RP ID. Each has a fresh random user handle that is never stored, and is kept apart
  from the login passkeys. Because it is discoverable, a browser may offer it in the sign-in
  account chooser; signing in with it fails.
- **Recovery** (Should, §18, built): the voter re-proves their identity to the registrar, who
  confirms "identity re-checked". All the voter's passkeys and sessions are revoked, and a recovery
  code is issued. A voter held as `pending_review` can also be recovered, which revokes their
  passkeys, but gets no new code. Each enroll or revoke is a board entry with no PII (§13.2), so
  the per-county recovery count is public. The registrar who issued a code or ran a recovery is
  recorded in `application_events` (THREAT_MODEL R-1).
  - **"Lost your passkey?"** (Phase 5a). In the voting wizard's sign-in step the voter redoes
    their details and the DMV check-in: the page files a **fresh application** with those details
    (its status token is kept in memory only) and posts `POST /sim/recovery-check-in` with it. The
    simulated registrar of that county checks the token with the county, exactly as my-code does,
    then runs `POST /registrar/applications/:id/recover-account` on that application (§14). In
    one transaction, with no state call, the county finds this county's application **for the
    current year** with the same licence that is `registered` or `pending_review` and whose every
    detail matches (`identitiesMatch`, the comparison the state's DMV check uses), then:
    - `registered` with an active passkey: revokes every passkey and issues a **recovery** code
      (`recovered`);
    - `registered` with no passkey or no account yet: an **initial** code (`code_issued`) instead
      of a refusal;
    - `pending_review` with a passkey: revokes them, no code (`revoked_held`);
    - `pending_review` without one: 409 `held_for_review`, nothing written;
    - no match: 409 `no_registration`, the same answer whatever detail differs.

    The proving application is rejected as `duplicate_application`, and both events are recorded
    under the registrar who ran it (here the simulator's registrar account). The answer has no PII
    and never the matched application's id. A voter registered only for an earlier year renews
    first. The code goes only into the simulator's answer to the holder of that status token
    (§20). The existing registrar route `/registrar/applications/:id/recovery` is unchanged
    except for the passphrase (below).
  - **Recovery and the passphrase** (2026-12-04). A forgotten passphrase is fixed by recovery,
    which is in person with an ID re-check:
    - `recover-account` ("Lost your passkey?"): the fresh application carries a **new**
      passphrase key, and the code it issues (`recovered` or `code_issued`) is bound to that new
      key, so the old passphrase is refused and the new one works. A fresh application without a
      key (the old site, an API client) gets a 12-character, 15-minute code that enrolls alone:
      recovery is the in-person path, and that code is handed over at the counter, not mailed;
    - the older registrar route `/recovery` and a code the registrar issues by hand
      (`/enrollment-code`) are mailed letters: bound to the registration's passphrase (the key
      that decides above, §5 "Which passphrase a code needs"). The registrar's browser never
      handles a voter's passphrase. `/recovery` checks this before it revokes anything;
    - a passphrase chosen in a recovery is **not remembered** for later letters: a code issued
      afterwards by `/enrollment-code` or `/recovery` again needs the registration's passphrase,
      not the recovery's. The registrar page's note and the `/vote/enroll` hint say so (§15).
- **Registrars and election admins** also use passkeys. A county's first registrar enrolls with a
  one-time code printed by a CLI (`npm run admin:bootstrap -- --tier dallas`). An election admin
  enrolls at federal the same way (`npm run admin:bootstrap -- --tier federal`), choosing "Federal
  election office" on `/manage/enroll`. The tier must have started once, and running the CLI again adds
  another registrar or admin. Since 2026-12-04 the CLI also loads the tier's signing key the way
  the launcher does (`TIER_SIGNING_KEY_<ID>`, else `keys/<tier>.key` in `VS_KEYS_DIR` or the
  default keys folder) and refuses a key that doesn't match the config's public key, because the
  code is stored under the tier's keyed hash (above); it never prints the key. Bootstrap codes stay
  12 characters and 15 minutes. State tiers have neither. Each tier's database fixes the roles it
  accepts: county migration 0101 allows voters and registrars only, and federal migration 0302
  allows admins only, with admin bootstrap codes as the only enrollment codes.
- **Rate limits** (in memory, per process, fixed windows): apply 5 per 10 minutes, application
  status 30 per 10 minutes, enrollment code 10 per 10 minutes, login 20 per minute. Since
  2026-12-02 also: election create at federal 10 per hour, and a registrar's enrollment codes and
  recoveries together 20 per 10 minutes, counted per client and again per registrar account (both
  add rows that are never deleted). Since Phase 4b also, per client: `GET /me/ballot` 60 and
  `POST /me/voting-key/options` 10 per 10 minutes, each counted again per voter account;
  `POST /ballots` 30, `POST /ballots/spoiled` 20 and `POST /alerts/mismatch` 10 per 10 minutes;
  `GET /ballots/:tc` and `GET /ballots?alias=` together 120 per minute; `GET /roster` 30 per
  minute. Since Phase 5a also: `POST /demo-year` at federal (Start next year) 2 per hour per
  client, before the session check; `GET /demo-year` at every tier 120 per minute per client, except
  that a request carrying a valid tier signature from a configured state or county (its pinned
  key, the audience, the skew window and the replay cache, as for any signed request) is not
  counted, so the 18 followers' polls over loopback never share one bucket; the new
  `GET /applications/:id/registration` shares the `/status` budget (one budget for both); and
  `recover-account` shares the registrar's enrollment-code and recovery budget. Since Phase 5b also
  (§14): at federal, before the session check, Start the count 10 per hour, share uploads 30 and
  Certify 30 per 10 minutes per client, and `GET /elections/:id/count` 120 per minute; at every tier
  `GET /results` 120 and `GET /totals` 60 per minute (these reads exempt tier-signed requests, like
  `GET /demo-year`); and, for visitors of the public site only, `GET /reconcile` with
  `/reconcile/tcs` 120, `GET /alerts` with `/reconcile/status` 60 and `GET /reconcile/summary` 60
  per minute (§11.2). Since 2026-12-04 `POST /passkeys/register/passphrase-challenge` shares the
  enrollment-code budget with the options route (one limiter, 10 per 10 minutes per client, times
  the multiplier), so one passphrase enrollment costs 2 hits (challenge and options): about 5
  enrollments, or 5 passphrase guesses, per window per client per county. This is intended: a
  separate limiter would double online guessing. A refused request gets 429 `rate_limited` with
  `retry-after`. `RATE_LIMIT_MULTIPLIER` raises every limit for simulator and e2e runs.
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
    per hour, registrar enrollment codes and recoveries 200 per 10 minutes per county, (Phase
    5a) Start next year 4 per hour, because it disrupts every visitor, and (Phase 5b) Start the
    count 20 per hour and share uploads 100 per 10 minutes (a refused upload adds an audit row for
    good). A
    request refused by either bucket counts against neither. With the visitor caps on elections
    and applications (§14, §17), this bounds address rotation: one visitor can lock others out of
    such a route for one window, but cannot fill storage or the simulator's room (THREAT_MODEL
    R-17).
  - **Visitor budgets for voting** (Phase 4b). The voting routes' shared buckets count only rows
    actually stored (`VisitorBudget`: a check before the work counts nothing, a spend after a
    stored row counts one), so a refused or replayed request spends nothing. Apply and election
    create, above, count every allowed request instead. The budgets, for all visitors together
    (production web mode only, times `RATE_LIMIT_MULTIPLIER`): voting keys 200 per 10 minutes per
    county; cast ballots 300 per 10 minutes per county at every tier, where a newly recorded
    equivocation alert counts as one; spoiled ballots 200 per 10 minutes per county; recorded
    mismatch alerts 50 per 10 minutes per tier. Concurrent requests may overshoot a budget by
    their number (THREAT_MODEL S33).
- Simulated voters use `tools/virtual-authenticator`: a software P-256 authenticator that produces
  real WebAuthn registration and assertion responses. The servers run the same verification code
  for simulated and real voters.

## 7. Election lifecycle and manifest

`DRAFT → KEY_CEREMONY → OPEN → CLOSED → TALLYING → CERTIFIED`. The lifecycle is linear and
forward-only. Phase 3 built it up to CLOSED; Phase 5b built TALLYING and CERTIFIED with the count
(steps 6 and 7 below, §12).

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
   - **Names** (Phase 5a). The request may also carry `title` (the election's name) and
     `optionLabels` (`[{contestId, optionId, label}]`, the team names). Without them the
     template's title and labels apply, so requests from before 5a keep working. A label naming an
     option that isn't on this ballot (an unknown option, or an optional one not included), or
     listed twice, is 400 `unknown_option_label`; two options of one contest whose names collide
     (below) are 400 `duplicate_label`; a name outside the bounds is 400 `bad_request`. Nothing is
     written on a refusal. Federal stores the name and **every** option's effective name (the
     override, else the template's) append-only in `election_ballot_labels` (migration 0304). The
     `create` audit row records the name; the log line never carries a name or a label (they are
     visitors' free text).
   - **Bounds of a name** (`@vs/shared` `labels.ts`). A team name is 1–40 Unicode code points, an
     election name 1–80. Both must be trimmed and in NFC, and hold only letters, marks, numbers,
     punctuation, symbols and the ASCII space: no control, format or bidi-override character, no
     line or paragraph separator or other whitespace, no private use. A name is also refused if it
     holds any `Default_Ignorable_Code_Point` or U+2800 (braille blank), except U+FE0F right after
     a pictograph as phones type emoji; if it starts with a combining mark; or if it has no letter
     or number. Uniqueness within a contest compares a **visual skeleton** (NFKC, ignorables
     removed, lower-cased), so full-width and invisible look-alikes collide. Homoglyphs across
     scripts (a Latin and a Cyrillic "a") stay distinct (THREAT_MODEL S41).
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
   - **Version 2** (Phase 5a). Finalize now always signs a `version: 2` manifest: the same fields,
     plus the election's `year`, with `title` the election's own name and each option's `label`
     its team name from `election_ballot_labels` (an election created before 0304 gets the
     template's). The year is **federal's current year at finalize**. A name that no longer fits
     the template (the config changed since create) is 409 `invalid_labels`. A version 1 manifest
     stays valid everywhere, and its year is 2026 (`manifestYear`).
4. **OPEN.** Record 3 binds the manifest's hash. Open doesn't check the clock: intake enforces the
   manifest window (§10.3), and each tier accepts ballots only inside the window and while its own
   state is OPEN. Counties hand out aliases from now on (§10.1). Since Phase 5a open refuses an
   election whose year has passed (409 `election_year_passed`, nothing written), so the year of an
   OPEN election is the year it opened in. Followers never judge a manifest's year against their
   own.
5. **CLOSED.** The admin closes the election by hand, behind a confirm dialog (the **Close
   voting** test button does the same through the admin API, §20). Each tier refuses new ballots
   once it has applied CLOSED (409 `election_closed`, §10.3). When a county applies CLOSED, it
   **deletes its alias→voter links for that election in the same transaction**, and in that
   transaction also sets its voters' activity times to the close time, which ends every voter
   session at that county (§10.1). (Before Phase 5b this step said that every county had to match
   at all three tiers before tallying could start. Since 5b a county is counted from two of its
   three databases, step 6.)
6. **TALLYING: Start the count** (Phase 5b; `POST /elections/:id/start-count {confirm: true}`, on
   `/manage/admin` behind a confirm dialog). Federal takes a fresh look at every county of the
   manifest (the `/reconcile/summary` snapshot at the county, at its state and its own), decides
   each county's outcome by two of three, and signs the **count basis** (§12). Record 5
   (CLOSED → TALLYING), its `state_change` board entry, the basis and its `count_basis` board entry
   (in that board order) and the `start_count` audit row are **one transaction**.
   - Record 5 keeps the version 1 record shape, because the deployed site parses records strictly,
     so it doesn't carry the basis hash. The basis binds to record 5 instead: it carries
     `tallyingRecordHash` (the hash of record 5) and record 5's `at`, and every verifier checks
     both. Federal signing two bases for one record 5 is caught as `basis_conflict` at followers
     and `basis_equivocation` in `trustee:decrypt` (§12).
   - **The count-look lock.** Start-count holds a session advisory lock (`COUNT_LOOK_LOCK_KEY`,
     7 316 802 026, in `lifecycle/store.ts`) from before its look until record 5 has committed. The
     demo's Simulate cheating takes the same lock at federal (§17, §20), so no cheat lands between
     federal's look at a tier and record 5 (that tier would otherwise refuse a basis that described
     it truthfully).
   - **Followers still closing.** A state or county applies CLOSED by pull, seconds after federal.
     For 60 s after record 4 (`FOLLOWERS_CLOSING_GRACE_MS`), a look that finds any follower still
     reporting OPEN is refused with 409 `followers_closing` ("try again in a few seconds"), nothing
     written, because the basis is append-only and that tier's counties would be counted without
     it for good. After the 60 s a follower still OPEN is a tier that is not closed, like an
     unreachable one: the odd one for its counties.
   - Then, in the record 5 transaction under the election lock, federal's own snapshot of every
     county it observed must be unchanged (409 `snapshot_changed`), and federal checks its own basis
     with the same `checkCountBasis` every verifier runs.
7. **CERTIFIED: Certify** (Phase 5b; `POST /elections/:id/certify {confirm: true}`, admin). Once
   the trustees' shares are in and the tiers have published their results, federal fetches every
   state's and county's signed results and certifies only when every tier that **agreed** on a
   counted county published exactly federal's numbers (§12). Success signs record 6
   (TALLYING → CERTIFIED) with the `certify` audit row; any refusal writes nothing.

The **New election** form (Phase 5a; §15, §20) runs steps 1–4 in one press: the simulator
creates the election (id `sim-YYYYMMDD-HHMMSS`) with the form's name, team names and optional
teams, generates and uploads all four trustee keys, finalizes, checks the result the way the
trustees would (§8.2), and only then opens it. **Randomize election** (Phase 4a, kept for sites
built before 5a) is the same job with a random draw of the form: Team C about one time in three,
the template's names.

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
- **Version 2 manifests** (Phase 5a) are checked the same way, except that the **title and the
  labels are free text**: the contest structure stays pinned to the template (contest ids, order,
  jurisdiction, contest title, selections, option ids and order, which optional options run, no
  extra fields), but the labels and the election name need not equal the config. Their bounds and
  uniqueness are part of the manifest schema, so a version 2 manifest with a name out of bounds or
  two colliding labels fails parsing; at a follower the whole election detail that embeds it is
  refused as `malformed`. A version 1 manifest is still held to the template's title and labels.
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

**Start next year: the demo year** (Phase 5a, 2026-12-03). Registration expires every January 1st
(§5), so a demo needs a way to reach "next year" without waiting for it. Federal signs a
**demo-year record** `{format: "vs-demo-year/v1", year, at}` under `vs/sig/demo-year/v1` (§9), and
every state and county follows it the way it follows lifecycle records.
- **Federal: `POST /demo-year`** `{year, confirm: true}`, election admin session. In order: the
  rate limits, before the session (2 per hour per client, 4 per hour for all visitors, §6); the
  session; the body; `DEMO_YEAR_ENABLED` off: 409 `demo_year_disabled`. Then, in one transaction
  holding the election lock and then the demo-year lock (create and open take the election lock,
  so nothing opens meanwhile): any election OPEN: 409 `election_open` ("close the open elections
  first"); a year other than current + 1: 409 `demo_year_not_next`; a year more than 5 past the
  calendar year: 409 `demo_year_limit`. Otherwise federal signs the record, stores it with its own
  `demo_year` board entry, records who did it in `demo_year_actions`, and answers 201 with its
  status. The log line carries the year and the admin's principal id.
- **Every tier: `GET /demo-year`** (public) answers `vs-demo-year-status/v1`: the tier, its
  `DEMO_YEAR_ENABLED` flag, its calendar year, its current year and the records it stored
  (ascending).
- **Followers.** Each state's and county's follow pass first reads federal's `GET /demo-year`,
  **before** the election list, so a pass never applies an election before the year it belongs
  to; a failure there never stops the election part. Each listed record must verify under the
  **pinned** federal key (forged or tampered: refused). A record for a year already stored with
  the same hash is a replay and is skipped; with a different hash it is logged as a conflict
  (federal signed two records for one year). A record must be for a later year than the newest
  one accepted so far (`not_forward`), and at most 5 years past this tier's calendar year
  (`too_far_ahead`). The rest are applied ascending in one transaction under the demo-year lock,
  each as a `demo_year_records` row with this tier's own `demo_year` board entry carrying federal's
  signed record word for word. A database trigger refuses any record that isn't after the newest
  stored one (SQLSTATE `VS006`), and the table is append-only. With `DEMO_YEAR_ENABLED` off a tier
  applies nothing and logs every listed record as refused. Logs carry years, counts and reasons
  only.
- **The browser and the simulator** read federal's `GET /demo-year` and verify every record against
  the pinned key themselves (`evaluateDemoYearRecords` in `@vs/crypto/election`); they never take
  federal's unsigned `currentYear` on trust.
- **What it changes.** Every registration of an earlier year stops counting: voters register again
  (renew) for the new year (§5). Federal refuses it while any election is OPEN, so the simulator's
  Start next year job closes the open elections first (§20). A demo reset deletes the records and
  returns the demo to the calendar year (§17).
- **`DEMO_YEAR_ENABLED`** (default `false`) is a demo-only flag: `npm run demo` and `npm run host`
  force it on, and it is off in tests (unless a test sets it), in `npm run dev` and in any real
  deployment. A record isn't bound to one demo instance (THREAT_MODEL R-26).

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
- since Phase 5a: a version 2 manifest whose `year` is the year federal reported when the job
  started ("the year changed during creation" otherwise), whose name is the form's, whose
  headline contest's team names are the form's in order, and whose other contests keep the
  template's names;
- none of federal's signed records binding another manifest;
- every state and county holding that same manifest (the S22 cross-check).

On any conflict, or if a tier hasn't confirmed within a timeout (60 s by default), the job fails
with `manifest_refused` and the election is left unopened at federal. Pressing New election (or
Randomize) again creates a new one. For the count (Phase 5b) the simulator's Count job calls
`trustee:decrypt`'s own code for each trustee in the same way, so its shares files land next to
the share files (§20).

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
- `npm run trustee:decrypt -- --share <file> --federal <url> [--out <dir>] [--tier-url <tierId>=<url> ...] [--config <path>]`
  (Phase 5b, `tools/trustee/src/decrypt.ts`) makes the trustee's **decryption shares** for the
  count (§8.6, §12). Before the secret touches anything it checks, in order, and the first failure
  wins:
  1. the arguments and the share file (errors name the path and fields, never the contents);
  2. federal's `GET /elections/:id`: exactly `trustee:check`'s manifest check (the same code), so a
     substituted key is `key_substituted`;
  3. federal's lifecycle records, verified as a chain under the pinned key: a verified record 5
     must be there (`not_tallying`);
  4. federal's `GET /elections/:id/count`: the signed count basis, fully verified
     (`checkCountBasis`, §12), refused with its reason;
  5. every state's and county's `GET /results` (`--tier-url`, else the config's address): a tier
     that accepted **another** basis is federal equivocating (`basis_equivocation`); a tier the
     basis counts on (an agreeing tier of some counted county) that refused it is
     `basis_disputed`; an agreeing tier that hasn't answered or re-checked the basis yet means "run
     again once every tier has re-checked the basis" (exit 1). A tier the basis treats as odd for
     every county is only warned about.

  Before writing, it prints a **warning** for every county counted two of three (the outvoted
  tier and both ballot counts: "If the two agreeing tiers colluded, they chose what you decrypt")
  and for every counted county with 2 or fewer ballots ("its decrypted result shows how those
  voters voted"), because the trustee can't tell which side of a two-of-three split is honest
  (THREAT_MODEL S25, R-28). With nothing to decrypt (no county has ballots) it says so and writes
  nothing. Otherwise it writes `<trustee>.shares.json` (format `vs-trustee-shares/v1`, §8.6) to
  `--out` (created if missing) or the share file's folder: never over an existing file, mode 0644,
  and atomically (a temp file in the same folder, hard-linked into place), so a stop or a full disk
  never leaves a truncated file. It prints the number of shares and counties, the basis summary
  ("<a> agreed, <t> two of three, <w> withheld") and "Give this file to the election admin to
  upload on the website's Election admin page." The secret and the share values are never printed.
  Exit codes as `trustee:check`: 0 written (or nothing to decrypt), 2 refused (manifest, key,
  basis, equivocation, dispute), 1 a usage, I/O or network error, or a tier that hasn't confirmed
  the basis yet.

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

- **Audit** reveals every `(m, r)` in the page. The page recomputes `α` and `β`, checks that they
  give the same `tc` and the same choice, and shows the selections ("The ballot really said
  Team A", with each option's 0 or 1). The voter then re-encrypts with fresh randomness (a new
  `tc`), or changes the choice. Built in Phase 4b, on the ballot page itself (§15); there is no
  separate `/audit` page.
- **The spoil is signed** (as built). Before the reveal, the voting passkey signs the spoil
  challenge (§10.2), one more passkey prompt. `POST /ballots/spoiled` then goes to all three tiers
  with `{electionId, countyId, alias, ballot, tc, webauthn}`: the encrypted ballot (ciphertexts
  and proofs) and the assertion, **never the randomness**. Next to the alias, the randomness would
  publish the voter's likely choice. Each tier runs the intake's steps 1–5 on it (§10.3): OPEN and
  inside the window, county in scope, the alias's active roster key, `tc = H(ballot)`, the
  assertion, and the ballot's proofs. The proofs bind the ballot to the alias, so only the voter
  who encrypted a ballot can spoil it (THREAT_MODEL S38). The tier then stores the `tc` in
  `spoiled_ballots` with a `ballot_spoiled` board entry, still just `{electionId, countyId, tc}`.
  A spoiled `tc` can never be cast (409 `spoiled`), and a `tc` already cast can't be spoiled
  (409 `already_cast`). Spoiling the same `tc` again answers the stored row.
- Auditing in the same page only checks the same code. The strong check is the **independent
  verifier CLI** (`tools/verifier`, not built) or a second device (THREAT_MODEL R-3).

### 8.6 Decryption
For an aggregate ciphertext `(A, B)`, trustee `i` publishes `D_i = s_i·A`, with a Chaum–Pedersen
proof that `log_G K_i = log_A D_i` (tag `vs/dec`). The challenge context is
`(trusteeId, countyId, contestId, optionId)`, and the statement is `(K_i, A, B, D_i)`. Then
`M = B − ΣD_i = t·G`, and `t ∈ [0, N]` (N = the number of ballots) is found with a lookup table
or baby-step giant-step. Combining refuses to run if:
- the joint key isn't the sum of the trustee keys;
- a trustee's share is missing or duplicated;
- any share proof fails.

**As built** (Phase 5b; `packages/crypto/src/ballot/tally.ts` and `election/count-basis.ts`). The
aggregate ciphertexts are the **agreed totals** in federal's signed count basis (§12): one
**share target** per option row of every counted county (`basisShareTargets`, in basis county
order, then totals order; a county with 0 ballots has no rows and no targets). A count may have
at most 512 targets (start-count answers 409 `count_too_large` beyond that).
- **The shares file** (`vs-trustee-shares/v1`, written by `trustee:decrypt`, §8.2):
  `{format, electionId, trusteeId, basisHash, shares: [{trusteeId, countyId, contestId, optionId, share, proof}], createdAt}`,
  one share `D_i` with its proof per target, no target twice. It holds no secret.
- **Upload** (`POST /elections/:id/shares`, the election admin's session, §14). The admin uploads a
  trustee's whole file, as with trustee keys; the proofs are the trustee's evidence, so the route
  needs no trustee login. Federal checks it **all or nothing** (`verifyTrusteeShares`): the
  trustee is a manifest trustee, every share names that trustee, every target has exactly one
  share and nothing else is in the file (`shares_incomplete` otherwise), and every proof verifies
  against **that trustee's key in the manifest**, the joint key and the target's ciphertext from
  the basis. A false share is refused with 400 `invalid_share` naming the county, contest and
  option ("… has no valid proof; nothing was stored"); nothing is stored, and the attempt is
  recorded as a `shares_refused` row in `election_admin_actions` with the admin's id (THREAT_MODEL
  S16). An accepted file is stored with one `decryption_share` board entry for the trustee. The
  same file again answers 200; a different one 409 `shares_exist`.
- **Every tier verifies again.** Federal publishes the shares (`GET /elections/:id/count`, §14).
  Every state and county pulls them in its count pass and verifies **every proof itself**
  (`verifyTrusteeShares` for the counties of its scope) before it stores a trustee's shares, with
  its own `decryption_share` board entry. A trustee whose shares fail is refused at that tier,
  nothing of it is stored, and the tier's `/results` says `refused` with the reason; the other
  trustees' shares are unaffected.
- **Decrypting** (`decryptCountyResult`): for each contest of the county's ballot style and each
  option, in manifest order, `decryptTally` over the target's ciphertext with every manifest
  trustee's share, with the agreed ballot count as the largest possible value; a county whose
  agreed totals are empty gets zeros. It refuses a missing, extra or invalid share.

## 9. Keys

| Key | Who holds it | Where | Used for |
|---|---|---|---|
| Tier signing key (Ed25519), one per tier instance | that tier | `keys/<tier>.key` (gitignored). The hosted demo's server holds a copy of the PC's `keys/` in its checkout (folder 0700, files 0600, owned by the service user), copied over SSH; `npm run host` never creates or changes a key (§17) | board entries, confirmations, registry records, manifests (federal) |
| Code-hash key `K_code` (HMAC, 32 bytes), one per tier instance (2026-12-04) | that tier | nowhere on disk: derived when the tier identity is loaded (`loadTierIdentity`, before the seed is zeroed), `HKDF-SHA256(ikm = signing seed, no salt, info = lp("vs/key/enrollment-code-hash/v1") ‖ lp(tierId), 32 bytes)` (RFC 5869), kept inside the identity's closure, never a property. `admin:bootstrap` and the demo's bootstrap and access grants derive it the same way from the same key. No new key file, environment variable or deploy step | the v2 keyed hash of enrollment codes, `HMAC-SHA256(K_code, lp("vs/enrollment-code/v2") ‖ code)` (RFC 2104, §6) |
| Passphrase key (Ed25519), at most one per application (2026-12-04) | the voter, in their head: the secret half is re-derived from the passphrase each time and zeroed after use | the browser only, in memory (a Web Worker); the county stores the public half, the salt and the Argon2id parameters in `passphrase_keys`, never the passphrase or the seed | the proof that enrolls a code bound to it (§6) |
| Tier public keys | everyone | `config/jurisdictions.json` → pinned in the SPA build | verifying all of the above |
| Trustee share `s_i` | trustee (the simulator, in test mode) | `trustees/<electionId>/<trustee>.share.json` (gitignored); in the hosted demo `host-data/trustees/` on its server, a demonstration only (THREAT_MODEL R-19). A real trustee's share is **never on a server** | key ceremony, `trustee:check`, partial decryption |
| Voting passkey, one per voter per election | the voter's authenticator | discoverable, created with a fresh random user handle that is never stored and the `user.name` `Vote key · <year> election` (a version 2 manifest, Phase 5a: never the visitor-chosen name) or `Vote key · <first 48 code points of the title>` (version 1); its public key is stored only in `roster_keys` under the alias, at all three tiers; **never stored with the login passkeys** | signs ballots and spoils (§10.2) |
| Simulator state: simulated voters' software passkeys (exported from the virtual authenticator, secret keys included), status tokens and since 2026-12-04 their passphrase seeds (a random 32-byte Ed25519 seed per voter, the simulation's stand-in for a passphrase, §20), the simulator's registrar and admin passkeys, popularity settings, and since Phase 4b `votes/<electionId>/<county>.json`: each selected voter's voting passkey (secret key included), progress, `seq` and tracking code, the county's turnout, and the ground-truth tally as counts plus `untallied`, with sum(tally) + untallied = voted | the simulator | `sim-data/` (local demo) or `host-data/sim-data/` (hosted demo), gitignored, files mode 0600, written atomically, never printed or logged | test controls (§20) |
| Simulator counters (no secrets): `grants.json` (how many registrar and admin accounts visitors were given, counts only) and `issued-codes.json` (which applications got an enrollment code from the simulated registrar, by id and expiry only, never the code); since Phase 5b `cheats/<electionId>.json` and `counts/<electionId>.json` (what Simulate cheating did and the Count job's summary) | the simulator | the same `sim-data/` folder | the grant cap, replacing codes lost in a restart, the cheat cap and the election page's lists (§20) |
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
| `vs/sig/demo-year/v1` | `JCS(record)`: federal's demo-year records (Phase 5a, §7) |
| `vs/sig/count-basis/v1` | `JCS(basis)`: federal's count basis (Phase 5b, §12) |
| `vs/sig/request/v1` | tier-to-tier requests: `lp(method) ‖ lp(path) ‖ lp(sender) ‖ lp(audience) ‖ u64(timestampMs) ‖ SHA-256(body)` |
| `vs/sig/enroll-proof/v1` | not a tier key: the voter's **passphrase key** signs the enrollment proof payload (2026-12-04, §6) |

Election hashes are tagged the same way: `SHA-256(lp(tag) ‖ JCS(value))`, with
`vs/manifest-hash/v1` for the manifest hash that records carry from OPEN on,
`vs/election-record/v1` for the hash that links each lifecycle record to the one before it, and
(Phase 5a) `vs/demo-year-record/v1` for a demo-year record's hash, which followers compare to spot
a replay or a conflict, and (Phase 5b) `vs/count-basis/v1` for the count basis hash
(`countBasisHash`), which shares files, `decryption_share` and `result` entries carry. A test
proves that a manifest or lifecycle-record signature never verifies as a demo-year record, and the
reverse; another (`count-basis.test.ts`) that a count-basis signature never verifies as a
manifest, a lifecycle record or a demo-year record, and the reverse. The states' fingerprint HMAC (§5) uses its own
input tags: `vs/fp/v1` (2026 registrations) and `vs/fp/v2` (every other year, with the year).

The voter's voting passkey signs two tagged challenges (§10.2): `vs/cast/v1` to cast a ballot and
`vs/spoil/v1` to spoil an audited one, so a spoil signature can never cast a ballot, and the
reverse.

The enrollment passphrase (2026-12-04, §6) adds its own tags. `vs/sig/enroll-proof/v1` is in
`SIG_TAGS` beside the tier tags, so a proof signature never verifies under any other tag, nor
untagged (a test checks every tag). Derived tier keys have their own registry, `KEY_TAGS` in
`@vs/crypto/ledger` (`keyed.ts`), whose tags are HKDF `info` together with the tier id, so a derived
key is useless for any other purpose or tier: `vs/key/enrollment-code-hash/v1` (`K_code`, above).
Input tags: `vs/passphrase-kdf/v1` (the Argon2id password input), `vs/enroll-proof-code/v1` (the
code binding inside the proof payload), the purpose string `passkey-enrollment`,
`vs/enroll-proof-challenge/v1` (the stored hash of a proof challenge) and `vs/enrollment-code/v2`
(the HMAC input of a v2 code hash; v1 stays `vs/enrollment-code/v1`). Known-answer vectors pin
every one of them (§19).

Tier-to-tier requests carry their signature in the `x-vs-tier`, `x-vs-timestamp` and
`x-vs-signature` headers. Receivers keep a replay cache. A request that has a body but no raw body
bytes to verify is refused (401).

## 10. Casting a vote

### 10.1 Aliases, the voting passkey and the roster
Revised 2026-12-01 so that, once polls close, no table links a ballot to a voter. Built in Phase 4b
(2026-12-03).

1. **Alias.** While the election is OPEN and inside its window, the first time a voter
   `registered` for the election's year (Phase 5a, below; signed in with their login passkey)
   opens their ballot (`GET /me/ballot?election=`), the
   county gives them a random 128-bit **alias** for that election, stored in `alias_links`. A voter
   gets at most one alias per election (a unique constraint). Aliases are handed out on demand
   rather than all at Open, so voters who register during the election can still vote. The answer
   (`vs-my-ballot/v1`) also carries the next `seq`, the newest ballot the county holds for the
   alias, the active voting key with its `ready` flag, how many voting keys are left, the re-vote
   limit and the county's stored signed manifest.
2. **Voting passkey.** The browser then creates a **separate passkey just for this election**
   (`POST /me/voting-key/{options,verify}`): a fresh random user handle that is never stored, the
   `user.name` and `displayName` `Vote key · <year> election` for a version 2 manifest (never the
   visitor-chosen election name) or `Vote key · <title cut to 48 code points>` for version 1
   (`votingKeyUserName` in `@vs/shared`), and the same RP ID and verification rules as §6. The
   ceremony is bound to the voter's session and the election, never to the alias.
   - A credential that is already a login passkey, or any election's voting key, is refused (409
     `credential_exists`), so neither can ever link to the alias.
   - The county stores the public key **only in `roster_keys`, under the alias**, never in the
     login `passkeys` table, so the login records can't be matched against the roster later.
   - A new key revokes the alias's old one. An alias can have at most 10 voting keys, ever (409
     `voting_key_limit`). A voter who loses theirs while polls are open signs in and makes a new
     one.
3. **Roster.** Each new key is a signed `roster_entry` on the county's board. Its body lists the
   alias's complete active key set, which here is always exactly one key: the newest entry of an
   alias names its active key, and there is no separate revocation entry.
   - The county pushes the entry, exactly as it signed it, to its state and federal in parallel
     with a tier-signed `POST /roster`, and records each acknowledgement in `roster_pushes` (no
     alias, no voter id).
   - Each receiver checks the entry's hash and the county's board signature against the county's
     pinned key, then stores its own `roster_entry` copy and its own `roster_keys` row. So all three
     tiers can verify the voter's ballot signature **on their own**.
   - The voting-key call answers 200 only once both have stored it. Otherwise it answers 503
     `roster_not_stored`, the key stays stored at the county, and a retry loop pushes it (every
     `ROSTER_PUSH_INTERVAL_MS`, default 5 s, up to 50 entries a pass, while the election is OPEN).
     `GET /me/ballot` reports the key `ready` once both acknowledged it, and a ballot is cast only
     with a ready key.
   - Roster entries carry the alias and the key, never a name. `GET /roster` lists them at every
     tier.
4. **The link.** Only `alias_links` at the county links an alias to a voter. It has no timestamp
   column, and it is the one table where the app role may `DELETE` (§13.1). Ballots, roster entries
   and board entries carry the alias only. Request logs replace every path segment of 22 or more
   base64url characters with `:redacted` and drop the query string, so no alias, tracking code or
   credential id is logged; the front proxy logs paths the same way (§17).
5. **Forgetting.** When a county applies CLOSED (§7), the same transaction:
   - deletes every alias→voter link for that election, and every open voting-key ceremony row;
   - sets every voter session's `created_at`, `last_seen_at`, `expires_at` and `revoked_at`, and
     the voters' sign-in passkeys' `last_used_at`, to the close time (county migration 0103). This
     ends every voter session at that county, also for voters of another election still open
     there; they sign in again. Registrar sessions are untouched;
   - records the number of links deleted on its board (`alias_links_deleted`).

   From then on no table at any tier ties a ballot to a person. Other times remain: the board
   entries, `roster_keys.added_at`, `ballots.received_at`, the sign-in passkeys' `created_at` and
   the request logs. So an insider can still match a registration to a ballot by time when the two
   were minutes apart (THREAT_MODEL R-24). Re-voting (§10.6) is why the link lives until close
   rather than being deleted right after the confirmation.

**Nothing commits after CLOSED.** Every voting write (a cast, a spoil, a roster change at the
county or at a receiver) appends its board entry first, which locks `board_head` as every
lifecycle apply does, and only then re-reads the election state. Unless it is still OPEN (or, at a
roster receiver, KEY_CEREMONY), the transaction rolls back (409 `election_closed`, or 503
`election_not_open_yet`). Alias issuance
appends no entry: it takes `FOR SHARE` on the `election_state` row before it inserts, and a trigger
refuses a link unless the election is OPEN (`VS005`, §13.1). So at each tier no ballot, spoil,
roster change or link commits after that tier applied CLOSED. Writes about one alias also take a
transaction-scoped advisory lock on the alias, and casts and spoils one on the `tc`, in that order.
A state or federal accepts roster entries while the election is OPEN, or KEY_CEREMONY with a stored
manifest (a receiver still catching up with federal).

What the county still knows is **that** a voter took part (they have an alias), the same as a
poll book today. It never knows **how**: the ballot is encrypted, and only totals are ever
decrypted (§8.2, §12).

**Eligibility per year** (Phase 5a). The election's year is `manifestYear` of its signed manifest
(the `year` of a version 2 manifest, 2026 for version 1). The county issues an alias and a voting
key only to a voter whose application for **that year** is `registered`; otherwise 403
`not_registered` ("only a voter registered for <year> can vote in this election"):
- `GET /me/ballot` and `POST /me/voting-key/options` now check the election first (503
  `election_not_open_yet`, 409 `election_closed` or `outside_window`) and only then the
  registration, because the year comes from the election's manifest. Before 5a the 403 came first;
- `POST /me/voting-key/verify` reads the stored manifest's year inside its transaction (none
  stored: 503 `election_not_open_yet`) and checks the registration there.

The intake (§10.3) has **no year check**, at any tier: ballots are anonymous, so there is no voter
to look up. A ballot is accepted only under an active roster key, and roster keys go only to voters
registered for the election's year, so **the roster is the per-year eligibility list**.

An OPEN election whose year is before the county's current year (it stayed open across January
1st; Start next year can't do this, since federal refuses it while any election is OPEN) can still
be voted in, but only by voters registered for its year:
registration for that year has closed, so nobody new can join. The voting wizard says "Registration
for <Y> has closed, so only voters who registered for <Y> can vote in this election" and offers no
Register button. Operationally: replace an open election before January 1st.

The number of aliases in a county's roster must be no more than the voters registered there for
the election's year (THREAT_MODEL S14). Built in Phase 5b as cheating flag 1, in the browser
(§11.4): every tier's `GET /reconcile/summary` gives each county's `rosterAliases` (distinct
aliases in its `roster_keys`), and the website compares them with the state's registry count. It is
not an alert recorded at the state (the design first said the state would check it).

### 10.2 What the passkey signs
The ballot is signed by the voter's **voting passkey** (§10.1), not their login passkey. The exact
bytes (as built; before Phase 4b this section showed a plain concatenation):

```
cast:  SHA-256( lp("vs/cast/v1")  ‖ lp(electionId) ‖ lp(alias) ‖ u32be(seq) ‖ tc )
spoil: SHA-256( lp("vs/spoil/v1") ‖ lp(electionId) ‖ lp(alias) ‖ tc )
```

`lp(s)` is the UTF-8 byte length as a 4-byte big-endian integer, then the bytes. The alias is its
22-character base64url text, `tc` is the raw 32-byte tracking code with no length prefix, and `seq`
is an integer from 1 to 1,000,000. `computeCastChallenge` and `computeSpoilChallenge` in
`@vs/crypto/ledger` are the one implementation for the browser, the simulator and every tier.

The browser calls `navigator.credentials.get` with this challenge, allowing only the active voting
key, with UV required. The resulting assertion **is the voter's signature on this exact ballot**.
The challenge comes from the ballot itself, so all three tiers can check the same assertion without
a server-issued nonce. Replays are stopped by the rules in §10.3. `seq` starts at 1 and goes up by 1
with each re-vote. The spoil challenge signs an audited ballot's spoil (§8.5).

The cast request (identical for all three tiers) is
`{electionId, countyId, alias, seq, ballot, tc, webauthn: {credentialId, authenticatorData, clientDataJSON, signature}}`.

### 10.3 Intake: identical code at every tier
`packages/server-core/src/voting/intake.ts` is **one shared module**, so the tiers can't drift
apart in how they judge a ballot. The steps run in this order, and the first one that fails
answers. Steps 1–5 run outside any transaction, so CPU work never holds a lock. Refusal messages
never name an alias, credential id, public key, `tc` or `seq`.

| Step | Check | HTTP | `error` |
|---|---|---|---|
| route | the per-client `cast` limit, counting every request (§6) | 429 | `rate_limited` |
| route | the body is not a valid cast request | 400 | `bad_request` |
| route | the visitors' `cast` budget for the county is spent (§6) | 429 | `rate_limited` |
| 1 | the election is unknown at this tier, DRAFT or KEY_CEREMONY (a follower still catching up; retryable) | 503 | `election_not_open_yet` |
| 1 | CLOSED, TALLYING or CERTIFIED | 409 | `election_closed` |
| 1 | the time is outside the manifest window `[opensAt, closesAt)` | 409 | `outside_window` |
| 2 | `countyId` is not in this tier's scope | 404 | `county_not_in_scope` |
| 3 | the alias has no roster key for this election and county | 403 | `not_in_roster` |
| 3 | `credentialId` is not the alias's **active** voting key | 403 | `credential_not_active` |
| 4 | `tc` is not the hash of `ballot` | 400 | `tc_mismatch` |
| 4 | the WebAuthn assertion over the §10.2 challenge fails: top-level client data (no cross-origin iframe), type, challenge, origin, RP ID hash, UP and UV flags, and the signature against the roster key | 403 | `assertion_invalid` |
| 5 | the ballot's election, county or style differs from the manifest's style for the county | 400 | `wrong_style` |
| 5 | a point is badly encoded, or an `α` is the identity | 400 | `ballot_encoding` |
| 5 | a 0-or-1 or contest proof fails | 400 | `proof_invalid` |
| 6 | the same `(alias, seq)` with the same `tc` is stored | 200 | the stored confirmation (a replay) |
| 6 | the same `(alias, seq)` with a **different** `tc` is stored | 409 | `equivocation`, plus an alert |
| 6 | the `tc` was spoiled | 409 | `spoiled` |
| 6 | the `tc` is stored under another `(alias, seq)` | 409 | `duplicate_tc` |
| 6 | `seq ≠ last stored seq of the alias + 1` | 409 | `out_of_order` |
| 6 | `seq` is above `BALLOT_SEQ_LIMIT` (§10.6) | 409 | `revote_limit` |
| 6 | the key is no longer active (checked again under the alias lock) | 403 | `credential_not_active` |
| 6 | a re-vote: the superseded row's stored request no longer hashes to its `tc` | 409 | `stored_ballot_invalid`, plus an alert |
| 7 | after the board append, the state is no longer OPEN | 409 / 503 | `election_closed` / `election_not_open_yet` |
| 8 | stored | 200 | the new signed confirmation |

Steps 6 and 7 are one transaction. It takes the alias lock, then the `tc` lock, runs the step-6
checks, then:
- appends the `ballot_cast` board entry `{electionId, alias, seq, tc, countyId}`;
- re-reads the election state (§10.1);
- inserts the `ballots` row, which keeps the **cast request word for word**, assertion included,
  plus columns extracted from it, the board seq and `received_at`;
- updates the sealed totals and the counters (§11.1);
- commits.

Details of the rules:
- **Before a re-vote subtracts** the superseded ballot from the totals, the intake recomputes that
  row's `tc` from its stored request and checks every column against it. A row that fails (an
  insider edited it, THREAT_MODEL S03) stores nothing and records a `stored_ballot_invalid` alert.
- **Equivocation alerts** are recorded after the rollback, in their own transaction. They are keyed
  by `(election, county, alias, seq)` and the stored `tc`, without the submitted one, so each tier
  records at most one per `(alias, seq)`: the first conflicting ballot is the evidence. A newly
  recorded alert spends the visitors' cast budget, because it is a stored row. A failure to record
  it is logged with its SQLSTATE only and doesn't change the 409.
- **A retry near close stays safe.** When step 1 or 3 refuses (`election_closed`, `outside_window`,
  `election_not_open_yet`, `not_in_roster`, `credential_not_active`), the intake first looks,
  read-only, for an exactly stored `(election, alias, seq, tc)`. If it finds one, it answers 200
  with that ballot's confirmation, the same public answer `GET /ballots/:tc` gives. A new ballot is
  still refused. So a retry whose first answer was lost still gets its confirmation after close or
  after the key was replaced.
- Any other database error is reported as `voting: <SQLSTATE>`, so no PostgreSQL detail (which can
  quote a key) reaches a log. A unique violation on `tc` answers `duplicate_tc`.

The **signed confirmation** is
`{confirmation: {tier, electionId, countyId, alias, seq, tc, boardSeq, receivedAt}, signature}`.
The signature is over `lp("vs/sig/confirmation/v1") ‖ JCS(confirmation)` (§9). No signature is
stored. `received_at` is written in milliseconds from the tier's clock, so every answer about a
stored row (a replay, Check my vote) regenerates the same confirmation; Ed25519 is deterministic,
so the bytes are identical too.

### 10.4 The confirmation screen
The ballot page (§15) and the simulator (§20) use the same library, `@vs/voting-client`, and call
the same functions in the same order.

**Before anything is encrypted** (`loadBallotContext`), the browser:
1. asks the county `GET /me/ballot` and federal `GET /elections/:id`, in parallel;
2. verifies the county's signed manifest against the config and the pinned federal key, and
   federal's manifest and lifecycle records the same way (§7);
3. requires the two manifests to have the same hash, and federal's verified records to say OPEN;
4. asks the state and federal for their newest ballot of the alias
   (`GET /ballots?election=&county=&alias=`); the county's is in its `GET /me/ballot` answer.

**A tier that is behind.** If the three tiers' newest `(seq, tc)` differ, the page shows "Finishing
your earlier ballot" before anything else. For each ballot number that some tier lacks, it fetches
the stored cast request word for word from a tier that holds it, checks that it hashes to its `tc`,
and re-sends it unchanged to all three tiers. The tiers that hold it answer with their stored
confirmation; the lagging tier runs its full intake on the voter's own signature, so nothing is
trusted that the voter didn't sign. This is the catch-up of §11.3, done by the client. It stops a
ballot the county missed from turning the voter's next ballot into an equivocation at the state and
federal. Two different ballots under one number can't be repaired this way: the page stops with
`ballot_conflict` ("This needs an election official").

**Casting.** The browser sends the identical cast request (the same bytes) to its county, its state
and federal **in parallel**. For each reply it checks, in order: that it is a signed confirmation,
its signature against that tier's **pinned** key, that it names that tier, that its `tc` equals the
`tc` the browser computed itself, and that its election, county, alias and `seq` match. The screen
updates line by line, and each line names the voter's choice:

```
County Vote (Dallas County) - Team A - Confirmed ✓ board #1042
State Vote (State of Texas) - Team A - Confirmed ✓ board #2210
Federal Vote - Team A - Retrying… ⟳ (attempt 3, next try in 4 s)
```

- **The choice on each line** is the browser's own record of what it just encrypted. The tiers
  can't read it. A ✓ means that tier returned a signed confirmation for **exactly this encrypted
  ballot** (the same `tc`), so all three hold the voter's sealed Team A ballot. Whether the sealed
  ballot really says Team A is what the Benaloh audit checks (§8.5). The choice and the randomness
  live only in the page's memory: they are never written to browser storage or into the receipt,
  once the cast starts only a summary without them stays, and leaving the page forgets it.
- **Confirmed:** the signature is valid and the `tc` matches.
- **Retrying…:** no answer, a timeout (15 s), a 5xx or a 429. The browser re-sends the same bytes
  after 1, 2, 4, 8 and 15 s, then every 30 s, for as long as the page is open, visible or not
  (`BROWSER_RETRY`; a 429's `retry-after` is honoured up to 60 s). Leaving the page stops the
  retries, so the page asks the voter to keep it open. A cast that is confirmed at all three tiers
  is kept even if the page was left in the meantime.
- **Refused (code):** any other 4xx. It is final.
- **Mismatch ✗:** the reply has a different `tc`, a bad signature, or the wrong fields. Shown in
  red. If the reply was a signed confirmation, the browser reports it to `POST /alerts/mismatch` at
  each other tier **that confirmed** (one try): `{claim: {electionId, countyId, alias, seq, tc},
  reported}`. Only a tier that confirmed holds the voter's ballot and can judge the claim.
  - A tier records a `confirmation_mismatch` alert only when the report is provable: the evidence
    is validly signed by another of the county's tiers (its pinned key, else 400
    `evidence_invalid`); it names the same election, county, alias and `seq` as the claim; the tier
    itself holds the claim's `tc` for that ballot; and the evidence names another `tc`. Anything
    else is 409 `not_verifiable`, and nothing is recorded.
  - Signed confirmations are public (§10.5), so a genuine confirmation of some other ballot can't
    accuse an honest tier (THREAT_MODEL S34). The alert records that two tiers hold different
    ballots under one `(alias, seq)`: either the accused tier lied, or the voter's key signed two
    ballots and sent them to different tiers.
  - A reply that isn't a signed confirmation is shown as a mismatch without evidence, and nothing
    is sent.
- "**Your vote has been confirmed across all 3 databases.**" appears **only** when all three lines are Confirmed.
- **The receipt** (`vs-receipt/v1`, downloaded as `vs-receipt-<election>-<county>-<seq>.json`) is
  `{format, electionId, countyId, alias, seq, tc, trackingCode, issuedAt, confirmations: {county, state, federal}}`.
  Its schema is strict, so it can't carry the choice. It doesn't say how they voted, so it can't be
  used to prove that to a vote buyer.
- **Re-voting** is offered only after the previous ballot is confirmed at all three tiers in this
  page, or, from a fresh page, after Check my vote finds it current at all three tiers, and only
  within `BALLOT_SEQ_LIMIT` (§10.6).

### 10.5 Check my vote
`/vote/check` (`/check` redirects there) asks each of the county's three tiers for
`GET /ballots/:tc`, in parallel, one try each, and shows the same three-line status. It needs no
login, but it needs the county: the receipt supplies it, or the voter picks the county and types the
tracking code. A receipt's three confirmations are first verified in the browser against the pinned
tier keys.

The answer (`vs-ballot-check/v1`) is `{format, tier, tc, electionId, countyId, status, confirmation, boardSeq}`:
- `active` (the alias's newest ballot) or `superseded`, with that ballot's regenerated signed
  confirmation, which the browser verifies against the tier's pinned key;
- `spoiled`, with no confirmation;
- 404 `not_found` otherwise.

Check my vote keeps working after close (the design first said "until polls close"), because the
same data is public on the boards. A stored row whose request no longer hashes to its `tc` is never
vouched for: 409 `stored_ballot_invalid`, plus an alert (THREAT_MODEL S03).

### 10.6 Re-voting
Re-voting goes through the same three-way flow with `seq + 1`, and the tally counts the **last
ballot per alias**: the sealed totals subtract the ballot a re-vote supersedes (§11.1). It lets a
voter override a coerced or stolen-credential ballot. When to offer it is in §10.4.
`BALLOT_SEQ_LIMIT` (optional, the same value at every tier) caps the highest `seq` an alias may
cast: a ballot above it is refused with 409 `revote_limit`. `npm run host` sets 20, so 19 re-votes;
unset, there is no limit. In-person override is Could (§18).

## 11. Sealed running totals and the reconciler

### 11.1 Running totals
Each tier keeps sealed totals for every county in its scope: `totals(county, contest, option) = (ΣA, ΣB)` over the **active**
ballots (the highest `seq` per alias). Built in Phase 4b (`packages/server-core/src/voting/totals.ts`):
inside the intake transaction, after its board append, every `(contest, option)` row becomes the
current value (or the identity pair) plus the new ballot's ciphertext, minus the superseded
ballot's on a re-vote. Every append at a tier queues on the `board_head` lock, so this
read-modify-write is serialised. A `counters` row per county counts the ballots (+1 only for an
alias's first ballot) and the submissions (+1 for every stored ballot). Point addition gives the
same result in any order, and ristretto encodings are canonical, so **two tiers holding the same
active ballots have byte-identical totals**, whatever order the ballots arrived in. They can be
compared without unsealing anything.

Public and live, per county per tier: the **ballot count** (aliases with at least one ballot), the
number of cast submissions, and the number of **registered voters** (the county's own count, and
the state's registry count for that county). Per-candidate totals stay sealed.

Public `GET /counts` at every tier (§14) was built in Phase 4a. Each answer comes from one
read-only snapshot of the `ballots` table. Federal reports registered voters as `null`, because its
cross-state fingerprints carry no county (§5). The ballot fields are filled only for
`?election=<id>`. Since Phase 5a registered voters are **per year**: with `?election=` those
registered for the election's year (from the manifest this tier stored), otherwise, or when no
manifest is stored here yet, those registered for the tier's current year. The answer's shape
(`vs-counts/v1`) is unchanged. Since Phase 4b a map colours each county by its turnout; since
Phase 5a that map is on each election's page (§15).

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

`GET /reconcile/summary?election=E` (Phase 5b, every tier) answers `vs-reconcile-summary/v1`: for
every county of the tier's scope, in config order, the same snapshot `/reconcile` gives, plus
`rosterAliases` (distinct aliases in `roster_keys` for that election and county), all from one
repeatable-read snapshot. Federal's start-count, the followers' re-check of the count basis (§12)
and the website's cheating checks (§11.4) read it.

**Rate limits** (Phase 5b). The website now polls these reads, so for visitors of the public site
(production web mode, the visitor class, §6) they are limited per client: `/reconcile` and
`/reconcile/tcs` share 120 per minute, `/alerts` and `/reconcile/status` 60 per minute, and
`/reconcile/summary` 60 per minute. Dev web mode, the local class (the simulator, peers'
reconcilers over loopback) and requests signed by another tier are never limited there, so the
reconcilers, the tests and `npm run demo` are unaffected.

**The loop** runs every 10 s (`RECONCILE_INTERVAL_MS`). When a pair's snapshots differ, the tier
fetches the peer's `GET /reconcile/tcs` list and diffs it, keyed by `(alias, seq)`. The diff can
find a missing ballot, an extra ballot, or a conflicting ballot (same `(alias, seq)`, different `tc`).
A difference that isn't visible in the ballot lists is still recorded:
- `totals_mismatch`: the ballot sets match but the totals don't;
- `snapshot_mismatch`: neither the ballot lists nor the totals explain the difference.

**The re-snapshot rule** (Phase 4b). Under continuous voting, the first snapshots and the later
`tc` lists can straddle a ballot in flight. So when the lists agree but the first snapshots did not,
the tier takes both snapshots once more (its own, then the peer's). Only a difference that is still
there becomes a `totals_mismatch` or `snapshot_mismatch` item; if they now match, the pair counts
as matching.

**The own-row sweep** (Phase 4b). The lists, the snapshots and the regenerated confirmations all
read the `alias`, `seq` and `tc` columns, so an insider who rewrites a stored request's ciphertexts
and leaves the `tc` column alone would change nothing they compare (THREAT_MODEL S03). Each run
therefore also re-checks a slice of the tier's own `ballots` rows, 200 by default
(`ownRowsPerRun`), in board order, continuing where the last run stopped and wrapping around. It
recomputes each row's `tc` from its stored request and checks every column. A row that fails is
recorded once as a `stored_ballot_invalid` alert naming its `tc`. The same check runs before a
re-vote subtracts a ballot (§10.3), and in `GET /ballots/:tc` and `GET /ballots?alias=`, which
never serve such a row.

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

Status (Phase 4b): the tier-to-tier forwarder is **not built**. The client does the same repair
instead: before a new ballot, the ballot page and the simulator read every tier's newest ballot of
the alias, fetch a ballot one tier lacks from a tier that holds it (`GET /ballots?alias=`), and
re-send it unchanged to all three (§10.4). A ballot that a tier missed while the voter's page was
closed stays missing there, and the reconciler reports it, until the voter opens the ballot page
again.

### 11.4 Cheating flags (built in Phase 5b)
The map marks a county **flagged for cheating** (a dashed outline, with the reason and the
evidence) when either check fails. Both are computed **in the browser** from public data only
(`web/src/lib/flags.ts`, node tests), so anyone can recompute them. The election's page reads,
while it is visible, every tier's `GET /counts?election=` and `GET /reconcile/summary?election=`
in parallel, every 10 s while voting is open and every 30 s after (`use-election-checks.ts`).

1. **More votes than registered.** The reference is the state's registry count of voters
   registered in that county for the election's year (`/counts` of the state). The county is
   flagged when, at any of its three tiers, the ballot count or the roster's voting aliases
   (`rosterAliases`, §10.1) exceed it. THREAT_MODEL S14, S23. The reasons name the tier, for
   example "Dallas County's database holds 141 ballots, but the State of Texas has only 130 voters
   registered there for 2026." or "Dallas County's roster lists 141 voting aliases, but only 130
   voters are registered there for 2026." A state that doesn't answer is "could not check: the
   state did not answer", not a flag.
2. **The databases don't match.** The county's three snapshots (county, state and federal, from
   `/reconcile/summary`) are compared on the five digest fields with the same two-of-three rule
   the count uses (`decideCountyOutcome`, §12). Three observed and not all equal is a flag: two of
   three names the odd tier ("The databases don't match: Dallas County's differs from the other
   two."), else "all three differ". Two observed that differ is a flag too ("… differ (<C> did not
   answer)"). Fewer than two observed is "could not check: <n> of 3 databases did not answer", and
   two that match with the third silent is "could not check fully"; an unreachable tier is never a
   cheating flag.
   - **The reconciler's grace, in the browser.** While voting is open a ballot can be in flight
     between the three databases, so a difference is raised as flag 2 only when a reconciler alert
     of a difference kind backs it (missing, extra or conflicting ballot, totals or snapshot
     mismatch, `stored_ballot_invalid`, `diff_overflow`, equivocation, confirmation mismatch; an
     unreachable peer alone is not one), or when the same mismatch (the same outcome and odd tier)
     has lasted 40 s (`FLAG2_GRACE_MS`: the reconciler's 30 s grace plus one poll). Until then the
     county is listed under "Differ right now": "The databases differ right now (ballots may be in
     flight between them); checked again in 10 s." After close nothing is in flight, so every
     difference is a flag at once.
   - **Evidence** is the three tiers' `/alerts` for that county (`?election=&county=`), fetched
     only for counties that flag 2 marks, while voting is open only once the mismatch was seen in
     two polls, again when the county's digests change or 30 s later, and turned into plain text
     (`evidenceLines`): missing and extra ballots grouped by the tier that holds them ("Dallas
     County's database holds 12 ballots that the State of Texas and Federal don't." / "The State
     of Texas and Federal hold 5 ballots that Dallas County's database doesn't."), conflicting
     ballots, a tier whose sealed totals differ from the other two, "n of <tier>'s stored ballots
     no longer match their tracking codes (changed after they were cast)", snapshot mismatches, an
     unreachable peer for more than 5 minutes, and the overflow count. Before any alert arrives:
     "Waiting for the reconcilers' alerts (they record what they find within about 50 seconds)."

On the page (§15): a dashed outline over each flagged county on the map (`--map-flag` with a
halo, so it reads over every fill in both themes), a legend entry "Dashed outline: flagged for
cheating", a "Cheating flag" column in the map's table, ", flagged for cheating: <short reasons>"
in each flagged county's text, and the **Cheating checks** section listing each flagged county
with its flags, reasons and evidence, the counties that differ right now, and those that could not
be checked.

The **Simulate cheating** buttons (§20) trigger them: stuffing a county raises flag 2 (the county
odd) and, once its ballots or roster pass the registered count, flag 1; tossing raises flag 2 (the
county odd); a state's edit raises flag 2 (the state odd) with its `stored_ballot_invalid` and
`totals_mismatch` evidence.

## 12. Tally

Built in Phase 5b (2026-12-04). The first design blocked the whole count while any county's
`totalsHash` differed at the three tiers. Since 2026-12-04 (Patrick) **each county is counted from
what two of its three databases agree on**; the odd one is named and ignored, and only a county
with no two agreeing is left out.

1. **The count basis** (federal, Start the count, §7 step 6; `services/federal/src/elections/count.ts`
   and `gather.ts`).
   - **The look.** For every state and county of the manifest, in parallel and over signed peer
     calls: `GET /election-status/:id`, then `GET /reconcile/summary?election=`. Per county and
     role (county, state, federal) that gives one **observation**: `ok` with the snapshot's five
     digest fields and its `asOf`; `unreachable` (`timeout`, `network`, `bad_response` or
     `http_<status>`); or `not_closed` (`state:<STATE>`, `no_record`, `record_invalid` when its last
     record isn't federal's signed record 4, or `other_manifest`). Federal's own observation is its
     own snapshot.
   - **The two-of-three rule** (`decideCountyOutcome` in `@vs/shared`, the same function the
     browser's flag 2 uses): three `ok` and equal: **agreed**; exactly two `ok` and equal (the third
     different, unreachable or not closed): **two_of_three**, and the third is the `oddTier`;
     anything else: **withheld**, `no_majority` (two or three observed, no two equal) or
     `too_few_observations` (at most one observed).
   - **The agreed totals.** For a counted county the basis carries the agreed sealed totals'
     ciphertexts (`totalsToJson`, the exact JSON `totalsHash` hashes): federal's own copy when its
     observation is the agreed one, else fetched from an agreeing tier, the county first, then the
     state, through `GET /totals?election=&county=` (§14) and checked to hash to the agreed
     `totalsHash`. None obtainable: withheld `totals_unavailable`. Totals that don't fit the
     county's ballot style (every contest and option, each row's ballot count equal to the agreed
     count): withheld `totals_malformed`.
   - **The basis** `{format: "vs-count-basis/v1", electionId, manifestHash, tallyingRecordHash, at, counties}`,
     each county `{countyId, observations: [county, state, federal], outcome, oddTier, reason, agreed, totals}`,
     signed by federal under `vs/sig/count-basis/v1` over its JCS bytes (§9), stored in
     `count_basis` with a `count_basis` board entry in record 5's transaction (§7).
2. **`checkCountBasis`** (`@vs/crypto/election`), one check run by federal on its own output, by
   every follower, by `trustee:decrypt`, by the simulator and by the browser. In order, the first
   failure wins: federal's signature under the pinned key (`malformed`, `bad_signature`); this
   election (`wrong_election`); the manifest hash (`manifest_mismatch`); record 5 (the verified
   record 5 of this election, its hash and its `at`: `record_mismatch`); the counties are exactly
   the manifest's ballot styles in manifest order (`counties_mismatch`); each county observes the
   county, its configured state and federal (`observations_mismatch`); each outcome follows from
   the observations by the rule above (`outcome_mismatch`); every counted county's totals hash to
   the agreed hash and fit the ballot style (`totals_mismatch`). A withheld county must follow from
   the observations, or be `totals_malformed`, or be `totals_unavailable` **only while federal's
   own observation isn't the agreed digest**: federal holding the agreed digest held the totals
   itself, so an honest federal never signs that combination, and every verifier refuses it.
3. **Every state and county re-checks the basis** for its own counties before storing it
   (`count/recheck.ts`, in its count pass, below). In order, the first refusal wins:
   1. `checkCountBasis` against the manifest and record 5 this tier verified itself;
   2. its own snapshot of each county, now, must equal what the basis says federal saw at this tier
      (`basis_misstates_self`); a county withheld as `totals_malformed` although this tier agreed
      and its own (the agreed) totals fit the ballot style is refused (`basis_misstates_totals`). A
      county withheld as `totals_unavailable` whose agreed totals this tier holds, or withheld as
      `too_few_observations` with this tier unobserved although it matches federal, is logged at
      error as evidence (a look can really fail, so it isn't provable);
   3. federal's `GET /reconcile/summary` now must equal federal's own observation in the basis
      (`basis_misstates_federal`); federal not answering **postpones** the re-check (nothing
      stored, tried again next pass);
   4. the third tier's snapshot (a county asks its state; a state its counties), as **evidence
      only**: `same`, `differs` (logged at error; it may be the odd tier the basis names),
      `unreachable` or `not_observed`;
   5. its own totals against the agreed ones (`agreed`, `differs` or `withheld`).

   A refused basis writes nothing, is logged at error on every pass while it persists, and shows
   on the tier's `/results` as `refused` with the reason. An accepted one is stored with the
   checks and the tier's own `count_basis` board entry carrying federal's signed basis word for
   word. A different, validly signed basis served later is logged as equivocation
   (`basis_conflict`); the stored one stays.
4. **Decryption shares.** Each trustee runs `trustee:decrypt` (§8.2), and the election admin
   uploads each trustee's file (§8.6). Federal verifies every proof (S16: a false share is 400
   `invalid_share` plus a `shares_refused` audit row, nothing stored) and publishes the shares in
   `GET /elections/:id/count`. Every state and county verifies every proof again for its scope
   before it stores them.
5. **Results at all three tiers** (`count/step.ts`, every tier; federal too). For each county of its
   scope, once:
   - basis withheld: **withheld** with the basis's reason, no numbers;
   - its own `totalsHash` differs from the agreed one (the odd tier, or a tier changed since):
     **disputed**, reason `totals_differ`, with its own totals hash and ballot count, no numbers;
   - otherwise, once every manifest trustee's shares for the county are stored: **counted**, with
     `decryptCountyResult`'s numbers (a county with 0 ballots gets zeros at once, without shares).

   Each result is a `result` board entry signed by that tier
   (`{format: "vs-result/v1", electionId, countyId, tier, basisHash, status, totalsHash, ballotCount, contests, reason}`)
   and a `results` row. `GET /results?election=` (`vs-results/v1`, every tier) serves the tier's
   basis status and checks, each trustee's share status (`stored`, `waiting`, `refused`,
   `not_needed`) and every result **as its board entry**, so anyone can verify it against the
   tier's pinned key (`verifyResultEntry`). Only per-county totals are ever decrypted, never a
   ballot. Results stay per county: no tier signs a state or national sum.
6. **Certify** (§7 step 7). In order: 409 `invalid_state` unless TALLYING; 409 `shares_missing`
   ("waiting for the decryption shares of <ids>") while a needed trustee's shares are missing; 409
   `results_missing` while federal's own results are incomplete (after one more pass). Federal then
   decrypts its **reference numbers** from the basis totals and asks every state and county for
   `/results`, in parallel. For every counted county, every **agreeing** role (county, state,
   federal, in that order) must have published exactly the reference numbers: an answer missing or
   invalid, or no result for the county yet, is 409 `results_missing` (naming the tier and county;
   try again); a tier that refused the basis is 409 `basis_refused`; a tier holding another basis, a
   result that doesn't verify under the tier's pinned key, a result that isn't `counted`, or other
   numbers is 409 `results_mismatch` (naming the tier and county). Odd tiers (expected to say
   disputed) and withheld counties aren't checked, so a dishonest odd tier can't block the count.
   Success signs record 6; any refusal writes nothing.
7. **The totals** are computed in the browser (`web/src/lib/totals.ts`) from results whose
   signatures it verified. Per county it resolves the three tiers' results against the basis
   (`resolveCountyResult`): **counted** when every agreeing tier published the same numbers;
   waiting, conflict or withheld otherwise. The national popular vote decides (the headline
   contest's votes over the counted counties; equal top is a tie); each state's winner is shown,
   and each county's county, state and federal results side by side, each marked identical,
   disputed, differs, withheld or not yet. The headline says **Winner** only once the count is
   final (federal's record 6 verified in this browser, and every county counted or withheld);
   before that it says **Leading** ("Tied so far", "No votes counted yet"). Every county withheld
   says "No county could be counted: every county was withheld (<reasons>)." (§15).
8. The independent verifier (`tools/verifier`, Should, not built) would rebuild everything from the
   public boards alone and check it: every ballot signature and proof, the totals, and the
   decryption proofs.

**The count loop** (`@vs/server-core/count`, every tier, registered after the follow loop at states
and counties so one pass applies record 5 and then counts). Every `ELECTION_SYNC_INTERVAL_MS` it
takes each election that is TALLYING or CERTIFIED and still has fewer results than counties in
scope, and runs the steps for it in order: federal's count view (followers), the basis (step 3),
the shares (step 4) and the results (step 5). Every write is one transaction under the election
lock that re-checks that the row isn't there yet, so the loop, `runForElection` (federal calls it
right after Start the count and after the last trustee's upload) and a restart can interleave
safely; refusals live in memory and are re-derived after a restart. **Back-off:** an election that
makes no progress for 6 passes (an abandoned count whose shares never come, a refused basis) is
looked at 5 s later, then 10, 20, 40 and at most every 60 s; any progress, or a change in what
federal serves (a new basis, upload or refusal), resets it. Passes asked for explicitly (`runOnce`
in tests, `runForElection`) are never throttled. Logs carry ids, counts, hashes and reasons only.

The **Count** test button (§20) runs the whole flow with the simulator acting as the federal admin
and the four trustees, and a trustee can be made to lie on the way.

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
| every tier | `enrollment_codes` (hashes only) | `SELECT, INSERT`; `UPDATE (attempts, used_at, superseded_at)`, and since common 0010 `proof_failures` |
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
| federal | `election_admin_actions`: every admin action with the admin's principal id (since Phase 5b also `start_count`, `shares`, `certify`, and `shares_refused` for a refused share upload, migration 0305) | `SELECT, INSERT` |

`election_records` also has a CHECK that pins the linear lifecycle (record *n* moves into the
*n*-th state) and ties the stored record's fields to its columns. A link trigger refuses a record
whose predecessor is missing (SQLSTATE `VS003`).

Voting tables (Phase 4b: common migration 0007, county 0102 and 0103). `ballots`, `totals`,
`counters` and `alerts` already existed (0002, 0003) with the grants above.

| Where | Table | Privileges |
|---|---|---|
| every tier (0007) | `roster_keys`: voting-key public keys (COSE) under their alias, with the county's and this tier's roster-entry seqs; no name or voter id | `SELECT, INSERT`; `UPDATE (status, revoked_at, revoked_county_board_seq, revoke_board_seq)` |
| every tier | `spoiled_ballots`: audited tracking codes (append-only) | `SELECT, INSERT` |
| county (0102) | `alias_links (election_id, alias, principal_id)`: the alias→voter link, unique per voter and election; no timestamp column | `SELECT, INSERT, DELETE` |
| county | `roster_pushes`: which roster entries the state and federal acknowledged; no alias, no voter id | `SELECT, INSERT`; `UPDATE (state_acked_at, federal_acked_at)` |
| county (0103) | `sessions` | adds `UPDATE (created_at, expires_at)`, so the CLOSED apply can set voter session times to the close time (§10.1) |

How they are protected:
- `roster_keys`: the credential id is the primary key, so a voting key is never reused, in any
  election. A partial unique index allows one active key per election and alias. A trigger lets an
  update only revoke an active key, once; any other change, a delete or a truncate raises `VS001`.
- `alias_links` is the one table where the app role gets `DELETE`. A trigger refuses the delete
  (`VS004`) unless this tier's `election_state` for that election is CLOSED or later **and** a
  CLOSED lifecycle record is stored. Another trigger refuses an insert unless the election is OPEN
  (`VS005`). Updates and truncates raise `VS001`. No other table holds both a voter id and an
  alias or voting key.
- `roster_pushes`: each acknowledgement column can be set once; any other change, a delete or a
  truncate raises `VS001`.
- `webauthn_challenges` gains an `election_id` column and the flow `voting_key`, which must carry a
  session and an election and never an enrollment code. Such a row is deleted when the ceremony
  succeeds and at close.
- `board_entries` accepts the eleventh entry type, `alias_links_deleted` (§13.2).

Per-year registration and the demo year (Phase 5a: common migration 0008, county 0104, state 0201,
federal 0304):

| Where | Table | Privileges |
|---|---|---|
| every tier (0008) | `demo_year_records`: federal's signed demo-year records this tier verified (federal: signed), one per year, each with its `demo_year` board entry's seq (§7) | `SELECT, INSERT` |
| federal (0304) | `election_ballot_labels (election_id, title, option_labels, created_at)`: each election's name and every option's team name, chosen at create (§7) | `SELECT, INSERT` |
| federal (0304) | `demo_year_actions (year, principal_id, created_at)`: which admin started each year, like `election_admin_actions` | `SELECT, INSERT` |

Changed tables:
- county `applications` gains `registration_year` (2000–2100, `NOT NULL`, no default, so the app
  must always say which year). `principal_id` is no longer unique on its own:
  `UNIQUE (principal_id, registration_year)`, so one account holds one application per year across
  years. A new index on `(licence_number, registration_year)` serves renewal and recovery, and the
  rejection reasons gain `registration_year_passed`. The `UPDATE` column grant is unchanged, so the
  app role can never change an application's year;
- state `registrations` gains `registration_year`; the licence is unique per year
  (`UNIQUE (licence_number, registration_year)`) instead of forever, and the name-and-birth-date
  index leads with the year;
- federal `fingerprints` gains `registration_year`, and the match index is
  `fingerprints_by_year_fp (registration_year, fp)`;
- `board_entries` accepts a twelfth entry type, `demo_year` (§13.2).

Every row that existed before these migrations is a 2026 row: each `ADD COLUMN` used the constant
default 2026, which was then dropped. Existing elections keep their version 1 manifests, whose year
is 2026. `demo_year_records` refuses a record that is not for a later year than every stored one
(trigger `vs_demo_year_forward_only`, SQLSTATE `VS006`, for the app and the owner role alike), and
it and the two federal tables are append-only (`VS001`).

The count (Phase 5b: common migration 0009, federal 0305). All three tables are append-only
(`VS001` on update, delete and truncate, for the app and the owner role alike), and each row's
statement is also on the tier's board:

| Where | Table | Privileges |
|---|---|---|
| every tier (0009) | `count_basis (election_id, basis, basis_hash, signature, checks, board_seq, stored_at)`: federal's signed count basis, one per election, as federal signed it (federal) or as this tier re-checked and accepted it (states, counties), with the re-check in `checks` (federal: `[]`); a CHECK ties `basis` to the format and the election id | `SELECT, INSERT` |
| every tier (0009) | `decryption_shares (election_id, trustee_id, county_id, contest_id, option_id, share, proof, board_seq, stored_at)`: the trustees' shares this tier verified, one per trustee and target, each with its proof and the seq of this tier's `decryption_share` entry for that trustee | `SELECT, INSERT` |
| every tier (0009) | `results (election_id, county_id, status, body, board_seq, stored_at)`: this tier's result per county (`counted`, `disputed` or `withheld`), the body of its `result` board entry; a CHECK ties the body's election, county, status and format to the columns | `SELECT, INSERT` |

`decryption_shares` and `results` reference `count_basis`, so nothing of the count is stored before
a basis is. Common 0009 also widens the board's entry-type CHECK to a thirteenth type,
`count_basis` (dropped and re-added, as 0008 did). Federal 0305 widens `election_admin_actions`'
action CHECK to `start_count`, `shares`, `shares_refused` and `certify`. A `shares_refused` row is
the only thing a refused (false) share upload leaves (THREAT_MODEL S16).

The enrollment passphrase (2026-12-04: common migration 0010, county 0105; §6). Common 0010 runs
at every tier, so state and federal get the tables unused, as with the other auth tables:

| Where | Table | Privileges |
|---|---|---|
| every tier (0010) | `passphrase_keys (id, public_key, salt, kdf, kdf_version, memory_kib, iterations, parallelism, created_at)`: the public half of a passphrase key (32 bytes), its 16-byte salt and Argon2id parameters, one per application; never the passphrase or the secret half. CHECKs pin the lengths, `argon2id`, version 19 and the bounds (memory 19 456–65 536 KiB, 2–8 iterations, parallelism 1). Append-only (`VS001`) | `SELECT, INSERT` |
| every tier (0010) | `enrollment_proof_challenges (id, enrollment_code_id, challenge_hash, created_at, expires_at, used_at)`: one-time proof challenges, stored as a tagged hash (unique, 32 bytes), bound to one code; a CHECK keeps the expiry within 10 minutes of creation (the app uses 120 s). One of the few tables with `DELETE`: an open challenge is dropped when a new one is asked for, and expired ones after an hour | `SELECT, INSERT, DELETE`; `UPDATE (used_at)` |

Changed tables:
- `enrollment_codes` (0010) gains `code_hash_version` (`smallint NOT NULL DEFAULT 1`, 1 or 2),
  `passphrase_key_id` (references `passphrase_keys`) and `proof_failures` (0–5, default 0), with
  two CHECKs: a key only on voter codes (`purpose` `initial` or `recovery`), and a key only with a
  v2 hash. The app role may update `proof_failures`, never `code_hash_version` or
  `passphrase_key_id`. The trigger `enrollment_codes_forward_only` (function
  `vs_enrollment_code_forward_only`, SQLSTATE `VS007`, for the app and the owner role alike)
  refuses lowering `attempts` or `proof_failures` and changing `used_at` or `superseded_at` once
  set;
- county `applications` (0105) gains `passphrase_key_id` (unique, references `passphrase_keys`),
  set at insert only: the column-list `UPDATE` grant is unchanged, so the app role can never change
  it;
- county `application_events` (0105) gains the action `enrollment_code_cancelled` and the actor
  `county`. A CHECK ties them: `enrollment_code_issued` and `passkey_recovery` stay
  `actor = 'registrar'` with no reason, and `enrollment_code_cancelled` must be `actor = 'county'`,
  no registrar and reason `passphrase_failures` (written with `IS NOT DISTINCT FROM`, so a NULL
  reason fails the CHECK instead of passing it).

The county's application row locks are `FOR NO KEY UPDATE` (§6, concurrency): they serialize the
registrar actions and the sync loop on one application exactly as `FOR UPDATE` did, but never block
the `KEY SHARE` that inserting a code-cancellation event takes on its application.

**Append-only.** `BEFORE UPDATE OR DELETE` row triggers and a `BEFORE TRUNCATE` statement trigger
on `ballots`, `board_entries`, `spoiled_ballots` and the append-only tables above raise SQLSTATE
`VS001`. The app role has no privilege to drop or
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

Entry types (thirteen since Phase 5b): `manifest`, `state_change`, `roster_entry`,
`credential_enroll`, `credential_revoke`, `ballot_cast`, `ballot_spoiled`, `alert`,
`decryption_share`, `result`, `alias_links_deleted`, `demo_year` and `count_basis`. The list is the
same in `@vs/shared` and `@vs/crypto/ledger`, and a test keeps them equal. Each body is validated
against its type's schema before it is appended. A `demo_year` entry's body is federal's signed demo-year
record `{record: {format, year, at}, signature}` word for word (§7): federal appends it when it
signs, and every state and county when it applies it, so anyone can verify the year change on any
board against the federal key. It holds no identity.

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

The Phase 4b voting entries:
- `roster_entry` is `{electionId, countyId, alias, credentials: [{credentialId, publicKey, algorithm}]}`.
  The list is the alias's **complete** active key set after the change. In this system it always
  holds exactly one key: a new key revokes every earlier key of the alias, so a reader finds an
  alias's active key in its newest `roster_entry`, and there is no separate revocation entry. The
  state and federal append the county's body word for word to their own boards (§10.1).
- `ballot_spoiled` is `{electionId, countyId, tc}`. It doesn't carry the alias or the voter's
  signature: each tier checks the signed spoil request (§8.5), but the board alone can't show a
  third party that the voter authorised it.
- `alias_links_deleted` is `{electionId, countyId, deleted, at}`: the number of alias→voter links
  the county deleted in the transaction that applied CLOSED (county boards only, §10.1).

`alert` entries carry the alert's body. Phase 4b added two alert kinds, and both carry the alias,
`seq` and tracking codes, never a name:
- `confirmation_mismatch`: a provable mismatch report from a voter's browser (§10.4), with the
  accused tier, the `tc` the observer holds and the accused tier's signed confirmation as evidence;
- `stored_ballot_invalid`: one of the observer's own `ballots` rows no longer hashes to its `tc`
  (§10.3, §11.2), recorded once per `tc`.

An `equivocation` alert (§10.3) is now recorded once per `(alias, seq)` per tier: its dedup key
leaves out the submitted `tc`.

The Phase 5b count entries (§12). Their bodies changed from the earlier sketch (one share per
entry), which no board ever held:
- `count_basis` is federal's signed count basis `{basis, signature}` word for word: federal appends
  it right after record 5's `state_change`, and every state and county when it accepts the basis,
  so anyone can verify the basis on any board against the federal key.
- `decryption_share` is **one entry per trustee per tier**:
  `{format: "vs-decryption-shares/v1", electionId, trusteeId, basisHash, shares}`, the shares this
  tier verified and stored for the counties of its scope, in share-target order.
- `result` is one entry per county per tier:
  `{format: "vs-result/v1", electionId, countyId, tier, basisHash, status, totalsHash, ballotCount, contests, reason}`.
  `contests` holds the decrypted counts only when `status` is `counted` (ballot-style order);
  `disputed` carries this tier's own totals hash and ballot count with reason `totals_differ`;
  `withheld` carries the basis's reason. `verifyBoardEntry` in `@vs/crypto/ledger` checks such an
  entry's hash and signature on its own, which is how the browser and certify verify results.

None of them holds an identity: aliases don't appear, only per-county sealed totals, shares and
counts.
Countersigned checkpoints between tiers are Could (§18). The three-way ballot comparison already
covers ballot custody.

### 13.3 Migrations
An advisory-locked runner applies `NNNN_name.sql` files from an ordered list of directories:
1. the common set in `packages/server-core/migrations` (0001–0099);
2. then the tier type's own directory, `services/<type>/migrations`: county 0100–0199, state
   0200–0299, federal 0300–0399.

`schema_migrations` stores each file's SHA-256, so editing a migration after it has run is refused
instead of silently drifting.

Built so far: common 0001–0007 (0004 auth, 0005 admin role, 0006 election lifecycle, 0007 voting:
`roster_keys`, `spoiled_ballots`, the `voting_key` challenge flow and the eleventh entry type),
county 0100 (registration), 0101 (roles), 0102 (voting: `alias_links`, `roster_pushes`) and 0103
(the `sessions` grant for the close), state 0200 (registry), and federal 0300 (fingerprints), 0301
(elections), 0302 (admin roles) and 0303 (`election_ballot_options`, append-only: which optional
template options an election includes). State and federal got no voting migration of their own.
Phase 5a added common 0008 (`demo_year_records`, the twelfth entry type), county 0104, state 0201
and federal 0304 (the registration year; `election_ballot_labels` and `demo_year_actions`), §13.1.
Phase 5b added common 0009 (`count_basis`, `decryption_shares`, `results` and the thirteenth entry
type) and federal 0305 (the count's admin actions), §13.1; county and state got none. The
enrollment passphrase (2026-12-04) added common 0010 (`passphrase_keys`,
`enrollment_proof_challenges`, the `enrollment_codes` columns and `VS007`) and county 0105
(`applications.passphrase_key_id` and the `application_events` action and actor), §13.1; state and
federal got none of their own.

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
| county | `POST /applications` | – (rate-limited) | `{countyId, identity, registrationYear?, passphraseKey?}` (the year since Phase 5a; absent: the county's current year; the optional passphrase key `{publicKey, kdf: {algorithm, version, memoryKiB, iterations, parallelism, salt}}` since 2026-12-04, §5, §6) → apply to register; returns the application id and a status token (unchanged). 429 `rate_limited` (§6: per client, and per county for all visitors together); 400 `wrong_county`; 400 `invalid_passphrase_key` (not a canonical Ed25519 point, or of small order; nothing written); 503 `year_not_current` for a year the county hasn't reached, 409 `registration_year_passed` for a passed one (§5); 409 `application_limit` once the county holds `APPLICATION_LIMIT` applications **of that registration year** (Phase 5a; before, of all years), or for a visitor of the public site `VISITOR_APPLICATION_LIMIT` (the message then says "from the website"), nothing written (built) |
| county | `GET /applications/:id/status` | status token as Bearer | application status (built) |
| county | `GET /applications/:id/registration` | status token as Bearer | Phase 5a: `vs-application-registration/v1`, the year, status and reason, and for a `registered` or `pending_review` application whether its account is `new` or a `renewal` and has a passkey (§5); no PII. 401 `unauthenticated`; 404 `not_found` (an unknown id and a wrong token look the same); 429 sharing `/status`'s budget (built) |
| county | `GET /registrar/queue` | R | submitted and recently decided applications (built). Its shape is frozen for older sites, so it doesn't show the year |
| county | `POST /registrar/applications/:id/{approve,reject}` | R | registrar decision; approve runs the DMV check and the registry submission (built). Since Phase 5a approve answers 503 `year_not_current` for an application of a year the county hasn't reached, and rejects one of a passed year as `registration_year_passed` (200, no state call). Since 2026-12-04 approve takes `{}` or `{acceptLongCodes: true}`: for an application with a passphrase key and no opt-in, a registration at once creates no account and no code (`enrollmentCode: null`, a valid value; a later code request issues it) |
| county | `POST /registrar/applications/:id/enrollment-code` | R | `{}` or (2026-12-04) `{acceptLongCodes: true}`: issue or re-issue a voter's code, bound to the account's deciding passphrase key (§5); 409 if not `registered` or already enrolled; 409 `long_code_not_accepted` for a key without the opt-in, nothing written; 429 `rate_limited` per client (before the session check), per registrar account and for all visitors together, a budget shared with recovery (§6) (built) |
| county | `POST /registrar/applications/:id/recovery` | R | `{identityReverified: true, acceptLongCodes?: true}`: revoke all passkeys and sessions; a code only if `registered`, bound to the registration's passphrase key; 409 `long_code_not_accepted` before anything is revoked for a key without the opt-in; 429 as for enrollment-code (built) |
| county | `POST /registrar/applications/:id/recover-account` | R | Phase 5a, "Lost your passkey?" (§6): `{identityReverified: true}` (since 2026-12-04 also `acceptLongCodes?: true`; the code is bound to the fresh application's own new passphrase key, and with a key but no opt-in 409 `long_code_not_accepted` right after the year checks, nothing written); `:id` is a fresh `submitted` application of the current year whose details match a `registered` or `pending_review` application of this county and year → `vs-recover-account/v1` `{applicationId, countyId, registrationYear, outcome: recovered / code_issued / revoked_held, enrollmentCode}`, no PII, never the matched id; `:id` is rejected as `duplicate_application`. 404 `not_found`; 409 `invalid_status`, `registration_year_passed`, `no_registration` or `held_for_review`; 503 `year_not_current`; 429 as for enrollment-code (built) |
| county | `GET /voter/registration` | V | the voter's own registration status, the newest application (built) |
| county | `GET /voter/registrations` | V | Phase 5a: `vs-voter-registrations/v1`, the county's current year and every application of this account, newest year first, at most 20 (built) |
| county | `POST /passkeys/register/passphrase-challenge` | enrollment code | 2026-12-04 (§6): `{enrollmentCode}` → `vs-passphrase-challenge/v1` `{format, countyId, passphraseRequired: false}` for a code with no passphrase key (nothing written), or `{format, countyId, passphraseRequired: true, challengeId, challenge, expiresAt, kdf}` (a one-time challenge, 120 s, and the key's salt and parameters). 429 `rate_limited` (the enrollment-code budget, shared with options); 400 `bad_request`; 400 `invalid_code` for any code that can't enroll (built) |
| county | `POST /passkeys/register/{options,verify}` | enrollment code or V | enroll a passkey (built). Since 2026-12-04 the options body with a code is `{enrollmentCode, passphraseProof?: {challengeId, challenge, signature}}`; for a code with a passphrase key: 400 `passphrase_required` (no proof, nothing written), `passphrase_challenge_invalid` (the challenge unknown, of another code, used, expired or with other bytes; it is spent) or `passphrase_mismatch` ("That passphrase does not match this code"; counted, and the fifth cancels the code), §6. The answers and verify are unchanged |
| county | `POST /login/{options,verify}` | – (rate-limited) | discoverable passkey login → session token (built) |
| county | `GET /session`, `POST /logout`, `GET /passkeys` | V or R | session view, logout, own passkeys (built) |
| county | `GET /me/ballot?election=` | V | `vs-my-ballot/v1`: the voter's alias (issued on the first call, §10.1), the next `seq`, the newest ballot the county holds for the alias, the active voting key with `ready`, voting keys left, `seqLimit`, and the county's signed manifest. 503 `election_not_open_yet`; 409 `election_closed` or `outside_window`; then (since Phase 5a, after the election checks) 403 `not_registered` unless registered for the election's year (§10.1); 429 per client and per voter account (built) |
| county | `POST /me/voting-key/options` | V | `{electionId}` → the creation options of this election's voting passkey. 409 `no_alias` (open the ballot first) or `voting_key_limit`; the same 403, 503 and 409 as `GET /me/ballot`; 429 per client, per voter account and for all visitors together (built) |
| county | `POST /me/voting-key/verify` | V | `{challengeId, response}` → stores the key under the alias, revoking the old one, and pushes the roster entry to the state and federal. 200 once both stored it, else 503 `roster_not_stored` (the county's loop retries). 400 `challenge_invalid` or `registration_failed`; 401 `unauthenticated` or `session_expired`; 409 `credential_exists`, `no_alias` or `voting_key_limit` (built) |
| state | `POST /dmv/verify` | T (county) | DMV match; per-county `no_match` budget (built) |
| state | `POST /registry` | T (county) | submit an approved registration, with its `registrationYear` since Phase 5a; 503 `year_not_current` for a future year, rejected `registration_year_passed` for a passed one (§5) (built) |
| state | `GET /registry/events?after=&limit=` | T (county) | status changes for that county's applications, by cursor (built) |
| federal | `POST /fingerprints` | T (state) | cross-state duplicate check, per year since Phase 5a (`registrationYear`); 503 `year_not_current` for a future year; 409 `fingerprint_conflict` for a re-send with another `fp` or year (built) |
| federal | `GET /fingerprints/flags?after=&limit=` | T (state) | duplicate flags for that state, by cursor (built) |
| federal | `POST /passkeys/register/{options,verify}`, `POST /login/{options,verify}`, `GET /session`, `POST /logout`, `GET /passkeys` | admin bootstrap code or A | election admin passkeys and sessions, the same routes as a county's (built). `POST /passkeys/register/passphrase-challenge` exists too (2026-12-04), but admin codes never carry a key, so it answers `passphraseRequired: false` |
| federal | `GET /elections`, `GET /elections/:id` | – | the 100 newest elections; one election with its trustee slots, signed manifest and signed lifecycle records. Followers, the website and `trustee:check` verify everything in it (built) |
| federal | `POST /elections` | A | `{electionId, includeOptional, title?, optionLabels?}` (the names since Phase 5a, §7) → create (DRAFT); 409 `election_exists`, 400 `unknown_optional_option`, `unknown_option_label` or `duplicate_label`. 429 `rate_limited` (10 per hour per visitor plus 20 per hour for all visitors, checked before the session, §6); 409 `election_limit` once federal holds `ELECTION_LIMIT` elections, or for a visitor of the public site once `VISITOR_ELECTION_LIMIT` elections exist whose ids don't start with `sim-`; 400 `reserved_election_id` for a visitor using a `sim-` id (reserved for the simulator). Nothing is written on a refusal (built) |
| federal | `POST /elections/:id/start-ceremony` | A | DRAFT → KEY_CEREMONY (built) |
| federal | `POST /elections/:id/trustees` | A | upload one trustee public key with its proof; 400 `invalid_trustee_key` or `unknown_trustee`, 409 `trustee_exists`, `duplicate_key` or `manifest_finalized` (built) |
| federal | `POST /elections/:id/finalize` | A | `{opensAt, closesAt}` → the signed manifest (version 2 with the year since Phase 5a); 409 `trustees_missing`, `manifest_exists` or `invalid_labels`, 400 `bad_window` (built) |
| federal | `POST /elections/:id/open`, `POST /elections/:id/close` | A | KEY_CEREMONY → OPEN (409 `manifest_missing` before finalize; since Phase 5a 409 `election_year_passed`); OPEN → CLOSED (body `{confirm: true}`) (built) |
| federal | `POST /elections/:id/start-count` | A | Phase 5b, Start the count (§7 step 6, §12): `{confirm: true}`, CLOSED → TALLYING → 201 `vs-count/v1` (the count view, below). In order: 429 `rate_limited` (10 per hour per client, 20 per hour for all visitors, before the session); the session (401/403); 400 `bad_request`; 404 `unknown_election`; 409 `invalid_state` unless CLOSED; 409 `followers_closing` while a state or county still reports OPEN within 60 s of record 4; 409 `count_too_large` beyond 512 share targets; in the record 5 transaction 409 `invalid_state` again and 409 `snapshot_changed` (federal's own database moved during the look). Nothing is written on a refusal (built) |
| federal | `POST /elections/:id/shares` | A | Phase 5b: one trustee's `vs-trustee-shares/v1` file from `trustee:decrypt` (§8.6), all or nothing → 201 `vs-count/v1`; the same file again 200. In order: 429 `rate_limited` (30 per 10 minutes per client, 100 per 10 minutes for all visitors, before the session); the session; 400 `bad_request` (a bad body, a file for another election, a secret `.share.json`, a share naming another trustee); 404 `unknown_election`; 409 `invalid_state` unless TALLYING; 409 `no_shares_needed`; 400 `unknown_trustee`; 409 `basis_mismatch` (computed for another basis); 409 `shares_exist` (a different file already stored); 400 `shares_incomplete`; 400 `invalid_share` naming the county, contest and option, with a `shares_refused` audit row and nothing else stored (THREAT_MODEL S16). After the last trustee's upload federal computes its own results (built) |
| federal | `POST /elections/:id/certify` | A | Phase 5b, Certify (§7 step 7, §12 step 6): `{confirm: true}`, TALLYING → CERTIFIED → 200 the election detail. In order: 429 `rate_limited` (30 per 10 minutes per client, before the session); the session; 400 `bad_request`; 404 `unknown_election`; 409 `invalid_state`; 409 `shares_missing`; 409 `results_missing` (federal's own, a tier that didn't answer, or a result not published yet; retry); 409 `basis_refused`; 409 `results_mismatch` (another basis, a result that doesn't verify, not counted, or other numbers), each naming the tier and county. Nothing is written on a refusal (built) |
| federal | `GET /elections/:id/count` | – | Phase 5b: `vs-count/v1` `{format, electionId, state, basis, basisHash, basisBoardSeq, trustees: [{trusteeId, shares, uploadedAt, boardSeq}], refusals}`: federal's signed count basis (null before the count), each trustee's stored shares in share-target order (null before its upload), and the newest 50 refused uploads `{trusteeId, countyId, contestId, optionId, reason: invalid_share, at}`. The election detail's shape is unchanged; this is a new route. 404 `unknown_election`; 429 (120 per minute per client; a request signed by another tier isn't counted) (built) |
| federal | `POST /demo-year` | A | Phase 5a, Start next year (§7): `{year, confirm: true}` → 201 `vs-demo-year-status/v1`. 429 `rate_limited` (2 per hour per client, 4 per hour for all visitors, before the session); 409 `demo_year_disabled`, `election_open`, `demo_year_not_next` or `demo_year_limit` (built) |
| all | `GET /demo-year` | – | Phase 5a: `vs-demo-year-status/v1`, this tier's flag, calendar year, current year and stored year records (§7). 429 `rate_limited` (120 per minute per client; a request signed by a configured state or county isn't counted) (built) |
| all | `GET /election-status/:id` | – | this tier's own view: state, stored manifest hash, last applied federal record; all nulls for an election it doesn't know yet (built) |
| all | `POST /ballots` | ballot signature (voting passkey) | cast; answers the signed confirmation, or one of the ordered error codes in §10.3 (built) |
| all | `POST /ballots/spoiled` | spoil signature (voting passkey) | `{electionId, countyId, alias, ballot, tc, webauthn}`, never the randomness (§8.5) → `{tier, electionId, countyId, tc, boardSeq, spoiledAt}`. The intake's step 1–5 codes; 409 `already_cast`; spoiling the same `tc` again answers the stored row; 429 per client and for all visitors together (built) |
| all | `GET /ballots/:tc` | – | Check my vote (`vs-ballot-check/v1`, §10.5), in every election state. 404 `not_found`; 409 `stored_ballot_invalid` (built) |
| all | `GET /ballots?election=&county=&alias=[&seq=]` | – | `vs-alias-ballots/v1`: the alias's newest `(seq, tc)` at this tier, and one stored cast request word for word (the newest, or that `seq`'s), for the client's catch-up (§10.4). 404 `county_not_in_scope`; 409 `stored_ballot_invalid`; shares the Check my vote limit (built) |
| all | `GET /reconcile?election=&county=`, `GET /reconcile/tcs?election=&county=` | – | reconciler (built, §11.2). Since Phase 5b visitors of the public site share 120 per minute per client across both (429 `rate_limited`); local, dev-mode and tier-signed requests are not limited |
| all | `GET /reconcile/summary?election=` | – | Phase 5b: `vs-reconcile-summary/v1`, every county of this tier's scope with its `/reconcile` snapshot and `rosterAliases` (§11.2). 400 `bad_request`; 429 for visitors only (60 per minute per client) (built) |
| all | `GET /totals?election=&county=` | – | Phase 5b: `vs-totals/v1` `{format, tier, electionId, countyId, state, totals, totalsHash, asOf}`, this tier's sealed totals of the county as ciphertexts (what federal fetches when it is itself the odd tier, §12). 400 `bad_request`; 404 `county_not_in_scope`; 409 `election_not_closed` before this tier applied CLOSED ("totals are public only after the election closed"); 429 (60 per minute per client; tier-signed requests aren't counted) (built) |
| all | `GET /results?election=` | – | Phase 5b: `vs-results/v1` `{format, tier, kind, electionId, state, basis: {status: none / accepted / refused, basisHash, reason, detail, checks}, shares: [{trusteeId, status: stored / waiting / refused / not_needed, reason, boardSeq}], results}`, each result as its signed `result` board entry (§12, §13.2); 200 with `state: null` and nothing in it for an unknown election. 400 `bad_request`; 429 (120 per minute per client; tier-signed requests aren't counted) (built) |
| all | `POST /alerts/mismatch` | evidence: a confirmation signed by another of the county's tiers | `{claim, reported}`, recorded only when provable (§10.4) → `{tier, recorded, alertId, boardSeq}`. 400 `evidence_invalid`; 404 `county_not_in_scope`; 409 `not_verifiable`; 429 per client and for all visitors together (built) |
| all | `GET /health` | – | tier id and kind, database status, board seq; 503 if the database is down (built) |
| all | `GET /board?after=&limit=`, `GET /board/head` | – | public board (built). Unknown query parameters are rejected with 400 |
| all | `GET /reconcile/status`, `GET /alerts` | – | per-pair reconciler status and recorded alerts (built). Since Phase 5b visitors of the public site share 60 per minute per client across both |
| all | `GET /counts?election=` | – | per county in this tier's scope: registered voters (county: its own; state: its registry; federal: `null`; since Phase 5a for the election's year, else the current year), and with `?election=` the ballot count and submissions; format `vs-counts/v1`, rate-limited (built, §11.1) |
| state, federal | `POST /roster` | T (county) | `{entry}`: the county's signed `roster_entry`, verified against its pinned key and stored as this tier's own copy (§10.1) → `{tier, electionId, countyId, alias, countyBoardSeq, applied, boardSeq}`. An entry already applied, or older, answers 200 `applied: false`. 403 `county_not_in_scope`; 400 `county_mismatch` or `entry_invalid`; 503 `election_not_open_yet`; 409 `election_closed`, `alias_conflict` or `credential_conflict` (built) |
| all | `GET /roster?election=&county=&after=&limit=` | – | `vs-roster/v1`: the county's roster, aliases in byte order with all their keys (revoked ones too), never a name. `limit` 1–1000 (default 500); `next` is the `after` of the next page. 404 `county_not_in_scope` (built) |

**Limits for the hosted demo** (2026-12-02; `BALLOT_SEQ_LIMIT` since Phase 4b). Five optional
variables bound what the open public demo can store. Unset means no limit; `npm run host` sets
them (§17):

| Variable | Tier | Value in `npm run host` | Effect |
|---|---|---|---|
| `ELECTION_LIMIT` | federal | 90 | `POST /elections` answers 409 `election_limit` once `election_state` holds this many rows. 90 stays below the 100 elections federal lists, so every election stays in the list followers read |
| `VISITOR_ELECTION_LIMIT` | federal | 20 | production web mode, visitors only: the same 409 once this many elections not made by the simulator exist, and `sim-` ids are refused (400 `reserved_election_id`). At most `ELECTION_LIMIT` |
| `APPLICATION_LIMIT` | county | 2000 | `POST /applications` answers 409 `application_limit` once the county holds this many applications **of the current registration year** (Phase 5a, so renewals don't eat the simulator's room; with the 5-years-ahead cap a county holds at most 6 × 2000). Concurrent applies may overshoot by at most the pool size |
| `VISITOR_APPLICATION_LIMIT` | county | 1800 | production web mode, visitors only: the same 409 at this count (per registration year since Phase 5a), so the rest stays free for the simulated voters (at most 130 per county). At most `APPLICATION_LIMIT` |
| `BALLOT_SEQ_LIMIT` | every tier (the same value) | 20 | the highest `seq` an alias may cast, so 19 re-votes: `POST /ballots` answers 409 `revote_limit` above it (§10.3). A different value at different tiers would let a re-vote be stored at some tiers only |

The checks run inside the create transaction, after the existing checks (`election_exists`,
`wrong_county`), so a refusal writes nothing. A tier refuses to start if a visitor limit is above
its total.

The simulator's own `/sim` routes are not tier routes; they are listed in §20, including the
hosting phase's `POST /sim/my-code`, `POST /sim/become-registrar` and `POST /sim/become-admin`,
Phase 4b's `GET /sim/status/v4`, `POST /sim/vote` and `POST /sim/close`, Phase 5a's
`GET /sim/status/v5`, `POST /sim/elections`, `POST /sim/check-in`, `POST /sim/recovery-check-in`
and `POST /sim/next-year`, and Phase 5b's `GET /sim/status/v6`, `POST /sim/count` and
`POST /sim/cheat`.

**Compatibility** (Phase 5b). Nothing the deployed site parses changed shape: the election list and
detail (also every admin action's answer that existed), `/counts`, `/election-status`,
`/demo-year`, the registration and voting answers. Everything the count needs is a new route.
Records 5 and 6 keep the version 1 record shape, which the deployed site's chain check already
accepts (§17).

**Compatibility** (the enrollment passphrase, 2026-12-04). Nothing the deployed site (2024e92)
parses changed shape, and its request bodies are all still accepted: the passphrase key, the proof
and `acceptLongCodes` are new optional fields, the challenge is a new route, and the simulator's
opt-ins are optional fields too (§20). A 16-character code is never put in an answer unless the
request said `acceptLongCodes: true`, which the old site never sends; its bundled schemas know only
12-character codes. Its applications carry no key, so they are legacy registrations that get
12-character, 15-minute codes and enroll with the code alone, end to end. The only visible
differences for it: its registrar page can't issue a code or run the older recovery for a
registration that has a passphrase (409 `long_code_not_accepted` with a message), and its approve
of such an application shows no code. A test (`tools/e2e/test/old-site-contract.e2e.test.ts`)
sends the 2024e92 bodies and compares every answer's keys with the 2024e92 key sets. New error
codes: `invalid_passphrase_key`, `passphrase_required`, `passphrase_challenge_invalid`,
`passphrase_mismatch` (400) and `long_code_not_accepted` (409). The new site against an old server
is not supported (server first, §17); its challenge call treats a 404 as "no passphrase needed".

## 15. Website (Vite + React SPA)

Every page carries a fixed **"SIMULATION – not a real election"** banner (built). The counties
are real places, so the site must never look like official election infrastructure. A
`#fragment` jump, such as the skip link, stops below the banner (`scroll-padding-top`).

| Page | Who | Notes |
|---|---|---|
| `/` | anyone | home page (Phase 5a): two cards, **Vote** ("Register for this year or sign in, then vote in an open election") and **Simulated elections** ("Create an election, simulate voters, watch the turnout"), then a short **How it works** list: registration once a year (county, state DMV, federal fingerprint), a passkey instead of a password, encrypted in your browser, three databases record every vote, the county forgets who you were. No map and no tier request: each election's turnout map is on its own page. (Before 5a the home page held the county map and the choices Vote and Manage Election.) |
| `/vote?county=&election=&notice=` | voter | the **voting wizard** (Phase 5a, below): register for this year or sign in, then vote. The query is optional and validated: a county in config, an election id, and only the fixed flag `already-registered`; anything else is ignored (built) |
| `/vote/enroll` | voter | a code a registrar gave you (an enrollment or a recovery code) → passkey, then sign in (built). Since 2026-12-04 a 16-character code from a letter also asks for the passphrase (below) |
| `/vote/check?county=` | anyone with a receipt or a tracking code | Check my vote: the 3-line status from `tc`, no sign-in (§10.5; built in Phase 4b, below) |
| `/elections` | anyone | the **election wizard's list** (Phase 5a, below): the demo year with Start next year, New election, and the simulator's elections (built) |
| `/elections/new` | anyone | the **New election** form (Phase 5a, below); since 2026-12-04 step 1 (Create) of the election wizard, with the same step bar (built) |
| `/elections/view?election=&step=` | anyone | **one election, one step at a time** (Phase 5a; a step-by-step wizard since 2026-12-04, below): `&step=create\|setup\|register\|vote\|cheat\|close\|count\|results`; no step = the default step. Old links without `step` keep working (built) |
| `/manage` | anyone | **Behind the scenes** (Phase 5a; before, Manage Election): the staff pages as cards, reached from each election's page rather than the main menu. Every page under it has a sub-navigation (Election status, Election admin, County registrar, Staff roles) (built) |
| `/manage/dev` | anyone | **Staff roles** (Phase 5a; before, Dev options with the test controls): Become a registrar, Become election admin, the simulated registrar's status and the limits (below) |
| `/manage/admin` | election admin | passkey sign-in at federal; create, start the key ceremony, upload trustee `.pub.json` files (checked in the browser first), finalize with the voting window, open, close behind a confirm dialog (built). Since Phase 5b, next to the key ceremony: at CLOSED **Start the count…** behind a confirm dialog ("Start the count?": "Federal takes a fresh look at every county's three databases, signs the count basis and moves the election to Tallying at every tier. This cannot be undone.", with the hint to wait until Election status shows every tier Closed); at TALLYING the basis per county, "Decryption shares: N of 4" with each trustee's state and any refused upload, **Upload decryption shares (.shares.json)** (at most 1 MiB, checked in the browser first: a secret `.share.json` is refused without sending anything, then the schema, the election, the basis hash and every proof), and **Certify** with federal's 409 texts; at CERTIFIED a "Certified" notice (built) |
| `/manage/registrar` | registrar | queue, approve, reject, enrollment codes, recovery (built) |
| `/manage/election` | public | the election at every tier: state, manifest hash, last record, Match / Catching up / Mismatch. The browser verifies federal's manifest and records against the pinned key and re-checks each tier's record itself. Built for all 19 tiers: the map coloured by each county's sync status, plus a list grouped by state. Since Phase 5b, from TALLYING on, each tier's row has a **Results** cell from its `/results` (polled with the page, every 5 s), every entry verified in the browser: "3 of 3 published ✓", "basis refused (<reason>)", "waiting for shares (2 of 4)", "did not answer" or "–" |
| `/manage/enroll` | registrar, election admin | staff enrollment: a county's code (any role) or, with "Federal election office", an election admin's code → passkey, then the registrar or admin page (built) |
| old URLs | anyone | ten redirects (`OLD_PATH_REDIRECTS`): `/register` and `/login` → `/vote`; `/enroll` → `/manage/enroll`; `/registrar` → `/manage/registrar`; `/election` → `/manage/election`; `/admin` → `/manage/admin`; (Phase 4b) `/check` → `/vote/check`; and (Phase 5a) `/vote/register`, `/vote/sign-in` and `/vote/ballot`, now steps of the voting wizard, → `/vote`. Each keeps the query string, so `/vote/ballot?county=&election=` opens the wizard on that election. Each target is a fixed page path in `web/src/lib/routes.ts`, never taken from the URL, so there is no open redirect and no redirect chain. Any other path shows "Page not found" |
| `/dashboard` | public | folded into each election's page: the map's table lists every county's ballot counts **at all 3 tiers side by side** and registered voters, and the Cheating checks panel (on the Vote, Cheat and Results steps) the flags with their evidence (§11.4) |
| `/results` | public | folded into each election's page (Phase 5b): the totals (the Results step since 2026-12-04) with the map coloured by county winner and county / state / federal results side by side. There is no separate page |
| `/secured` | public | **How it's secured** (after Phase 5b): one plain-language section per part of the system, each tagged with its course concept (confidentiality, integrity, availability, authentication, access control, privacy, separation of duties, auditing) and linked to the test button that demonstrates it |
| `/outbox` | dev | simulated email: vote notices, enrollment letters (Should) |

**The voting wizard** (`/vote`, Phase 5a, 2026-12-03). One guided page replaces the Vote landing,
`/vote/register`, `/vote/sign-in` and `/vote/ballot`. Its logic is a pure reducer in
`web/src/lib/vote-wizard.ts` (node tests cover every transition); the page performs the requests and
the storage side effects. It reuses the existing pieces: `ApplicationForm`, the register flow
(`register-flow.ts`, below), the ballot flow (`ballot-flow.ts`, now the `BallotFlow` component) and
`ProgressSteps`. A **step bar** of eight items, each marked done, current or not yet with a glyph
and a word (never colour alone): Start · Your details · DMV check-in · Registration · Sign in ·
Choose election · Ballot · Receipt. Focus moves to each new step's heading.
1. **Start.** "Register to vote for <year>" or "I'm already registered", with the year and where it
   comes from: "Demo year <Y> (federal's signed record checked in this browser)" or "<Y> (calendar
   year)" (§5, "The browser's year"). "Continue an application" takes a pasted status code. On
   load, a voter already signed in at the link's county (or at exactly one county) goes straight
   to Choose election; `notice=already-registered` opens Sign in with that notice; and a tab with
   an application still in progress resumes its checks.
2. **Your details.** The county and `ApplicationForm`, as in the register flow's form step below.
   Since 2026-12-04 the same form also asks the voter to **choose a passphrase** (below, "The
   enrollment passphrase on the website").
3. **DMV check-in (simulated).** "In a real election you would now show your ID at the county office
   (or the DMV), and a registrar would compare it with what you entered. In this simulation,
   pressing Check in is that visit." Check in files `POST /applications` with this year's
   `registrationYear`, saves the resume marker, then posts `POST /sim/check-in` with the status token
   (§20), so the simulated registrar approves at once. A failed check-in is a note, not a stop: the
   20-second fallback approves the application anyway. A 503 `year_not_current` is retried after 2,
   3 and 5 s; a 409 `registration_year_passed` re-reads the year and goes back to Start. Since
   2026-12-04 the application carries the passphrase key's public half, and a line says so: "Your
   application carries your passphrase key's public half; the county stores it with your
   application."
4. **Registration.** The register flow's live checks, followed with
   `GET /applications/:id/registration`, then one of:
   - **already registered** (`already_registered` from the state): "You are already registered for
     <year>", then sign-in with the fixed notice;
   - **renewed** (`account: renewal` with a passkey): "Your registration for <year> renewed your
     account at <county>. Sign in with the passkey you already have";
   - **new**: the one-time code (`POST /sim/my-code`), then the passkey, as in the register flow;
   - an application whose year passed: "This application was for <Y>; the demo is now in <C>",
     with a button to register for the new year; a rejection or a hold: the register flow's texts.
5. **Sign in** at the county with a discoverable passkey. Here are **"Lost your passkey?"** (below)
   and "Have a code from a registrar?" (→ `/vote/enroll`). A collapsed "Your registrations and
   passkeys" shows the voter's registrations, one per year, and their passkeys.
6. **Choose election.** The open elections, each verified in the browser (below), each card with
   its name, id, year, voting window, its first contest with the team names from the verified
   manifest (for example "President: Blue Herons · Red Foxes · Green Owls"), and whether this voter
   can vote in it (`GET /voter/registrations`, §5): only with a `registered` registration for that
   election's year. Otherwise "You are registered for <Y0>; this is a <Y> election. Register for
   <Y> to vote in it (your passkey keeps working)", with a Register button; or, for an election
   whose year has closed, "Registration for <Y> has closed, so only voters who registered for <Y>
   can vote in this election", with none (§10.1). A link's `election=` that is open and eligible is
   chosen at once.
7. **Ballot**: the Phase 4b ballot steps (below), for that county and election.
8. **Receipt**: the confirmation, the receipt download and Check my vote.

**"Lost your passkey?"** (Phase 5a). The voter redoes Your details and the DMV check-in in recovery
mode. This step never offers the sample identities and warns: "Sample identities are shared by
everyone who tries this demo, so this step does not offer them: recovering with someone else's
details would take over their account and lock them out." Check in files a fresh application (its
handle stays in memory, never stored) and posts `POST /sim/recovery-check-in` (§20), which runs the
county's `recover-account` (§6). Then "Create a new passkey" with the recovery code filled in
(never stored), and back to Sign in. `no_registration` returns to the details with "No
registration for <year> at <county> matches these details"; `revoked_held` says the registration is
held for review and gives no code. Without a simulator, the page sends the voter to a county
registrar and `/vote/enroll`. Since 2026-12-04 the recovery details ask for a **new** passphrase
(legend "Choose a new passphrase", note "Your recovery code will need this new passphrase."), and
the recovery code's passphrase field says "Use the new passphrase you chose for this recovery, not
the old one." (`PASSPHRASE_RECOVERY_CODE_HINT`).

**Storage.** Unchanged rules: only the existing `vs.applications` status tokens, the
`vs.registerFlow` marker and the voter session. The identity, every code, the recovery
application's token, the choice and ballot randomness are never stored. The enrollment passphrase
adds nothing stored: the passphrase and the seed live only in memory (below).

**The enrollment passphrase on the website** (2026-12-04, §6). Every check is named as it
happens:
- **Your details** (register mode). Inside the same form, before its buttons (`ApplicationForm`'s
  `extraFields`, checked by `beforeSubmit` together with the identity fields, so a refusal keeps
  the details), `PassphraseFields`: a fieldset "Choose a passphrase" with "Passphrase" and "Type it
  again" (`type="password"`, `autocomplete="new-password"`) and a "Show passphrase" checkbox; the
  rule hint ("At least 12 characters, or 3 or more words (for example four random words). Not your
  name. Capitals count; extra spaces don't.") and the strength line, both referenced by
  `aria-describedby`; the note "You'll need it together with the code from your letter. Nobody can
  look it up for you: if you forget it, re-register in person (Lost your passkey?)."; and the
  measure "Your passphrase never leaves this device. This browser turns it into a key (Argon2id,
  32 MiB, about a second) and sends the county only the key's public half." Each rule's error
  stands next to its field (`aria-invalid`), with focus on it; the name check uses the typed
  identity. On submit a `role="status"` line "Preparing your passphrase key… (Argon2id in this
  browser)" with a progress bar runs the key off the main thread (a random 16-byte salt), then the
  passphrase fields are cleared and the wizard holds only `{identity, passphraseKey}` (public
  data). A failure says "Your passphrase key could not be made in this browser. Try again." and
  keeps everything typed. In recover mode the legend and note change (above).
- **Create your passkey** (the register flow's passkey step, the recovery step and `/vote/enroll`,
  through `PassphraseEntry`). A "Your passphrase" field (`autocomplete="current-password"`, show
  checkbox) appears for a 16-character code or once the county answered that the code needs one,
  never for a code the county said needs none, with the note "In a real election the code arrives
  by mail. Your passphrase never leaves this device: it unlocks a key that signs a one-time
  challenge from the county." On submit, progress lines marked with a glyph and a word: "Asked
  <county> for a one-time challenge" · "Checked your passphrase in this browser (Argon2id)" ·
  "Signed the challenge with your passphrase key" · "<county> verified the signature against the
  key stored with your application" · "Passkey created". An empty field shows "Type your
  passphrase." at the field, which takes focus once it is enabled again; nothing is sent beyond the
  challenge request. A wrong passphrase shows "That passphrase does not match this code." with
  "After 5 wrong passphrases the code is cancelled and you need a new code.", the field cleared and
  focused, and the county-verify line failed. `invalid_code` now reads "This enrollment code is not
  valid. It may be mistyped, already used, replaced by a newer code, expired (a code from a letter
  lasts 14 days, one from the office 15 minutes) or cancelled after 5 wrong passphrases. Ask your
  county registrar for a new one." with Get a new code. The register flow remembers the code that
  just failed (memory only) and tells `POST /sim/my-code` about it (`failedCode`, §20), so a dead
  code is never offered again. The typed-code input takes 16 characters (`XXXX-XXXX-XXXX-XXXX`).
- **The passphrase in memory.** React state only while typed. It is cleared once an attempt
  signed a proof with it, whatever failed next, and kept only when the attempt failed before it was
  used (for example a network error on the challenge). It is never stored, logged or sent; the
  seed is zeroed inside the crypto functions. A JavaScript string can't be wiped
  (THREAT_MODEL R-31).
- **Off the main thread.** `lib/passphrase-runner.ts` runs the pure `lib/passphrase.ts` task in a
  module Web Worker (`lib/passphrase.worker.ts`, built as its own same-origin
  `/assets/passphrase.worker-*.js` with Vite's `worker.format: 'es'`, so `script-src 'self'`
  allows it and `_headers` is unchanged; never a blob worker) and terminates the worker after every
  task, with a 60 s timeout. If the browser has no `Worker`, it can't be created or it fails before
  answering, the task runs on the main thread with `argon2idAsync`, which yields every 10 ms after
  one first yield, so the status renders and the page stays responsive. Measured on the 2026-12-04
  walkthrough: about 0.6 s in desktop Edge, about the same with a 4× CPU throttle (the worker runs
  off the throttled main thread).
- **`/vote/enroll`.** The lead says a code from a letter has 16 characters, needs the passphrase
  chosen when registering and expires 14 days after it is issued, and one from the office has 12
  characters and expires after 15 minutes. The passphrase field appears as above, with
  `PASSPHRASE_ENROLL_HINT`: "Use the passphrase you chose when you registered. Only a code from
  Lost your passkey? needs the new one you chose there. Forgot it? Nobody can look it up: use Lost
  your passkey? to choose a new one." The staff page (`/manage/enroll`) is unchanged: no
  passphrase and no challenge call.
- **Registrar page.** It sends `acceptLongCodes: true` with approve, enrollment-code and
  recovery, and shows under a 16-character code: "This code needs the passphrase the voter chose
  when registering, not one set later in Lost your passkey?. In a real election it is mailed to the
  registered address; it expires in 14 days. The voter can't recover a forgotten passphrase here:
  they use Lost your passkey?, which sets a new one for its own code."

**The registration step** (the register flow, site restructure 2026-12-02, first a page at
`/vote/register`, since Phase 5a steps 2–4 of the voting wizard). The flow logic is a pure
state machine in `web/src/lib/register-flow.ts`, so the node tests cover every step. Each step shows the
county's real answer, never a simulated one.
1. **Form.** The county (grouped by state) and the application. "Use a sample identity" fills it with a
   made-up person from the simulated DMV. The website's samples use DMV indexes 0–69 and simulated
   voters use 70–199, so a person never collides with a simulated voter. On the public site a notice
   says that anyone can become a registrar there and read applications, so use a sample identity and
   never enter real personal details. The form forgets the details once it is submitted.
2. **Checking.** Five progress steps, each marked done, in progress, not started, failed or on hold
   from `GET /applications/:id/status` with the status token (in the voting wizard
   `GET /applications/:id/registration`, the same budget, §5):
   - Application received;
   - County registrar approval;
   - State registry and DMV check;
   - Federal duplicate check;
   - Registered.

   After 45 s on one status, a note says what is slow. A registrar who hasn't approved yet may not be
   set up, and the note says the visitor can approve it themselves (since Phase 5a: Behind the
   scenes, Staff roles). Slow state and federal checks are retried by themselves.
3. **Your enrollment code.** Once the status is `registered`, the page asks `POST /sim/my-code` with
   the status token it already holds (§20). It asks at once, then after 2, 3, 5, 10, 15 and 30 s. If
   no code has come by then, it stops and shows "No enrollment code yet". The visitor can:
   - ask again;
   - type a code a registrar gave them;
   - follow "Already created your passkey? Sign in". No new code is issued once a passkey exists.
4. **Create your passkey.** The page shows the code and how long it has left, and notes that in a real
   election it would arrive by mail at the registered address. The code is already filled in for
   creating the passkey. A code that no longer works offers "Get a new code". Since 2026-12-04 a
   16-character code also needs the passphrase, typed again here (above, "The enrollment
   passphrase on the website").
5. **You're registered.** This step gives the passkey's entry number on the county's public board,
   which holds no personal details. It then offers "Sign in and vote".

The other outcomes:
- **`already_registered`.** The state found the same licence in the same year (§5 step 4). The
  wizard says "You are already registered for <year>" and goes to Sign in with the fixed notice
  (`/vote?county=<id>&notice=already-registered` repeats it after a reload). It is driven only by that
  fixed flag. No other application's id, status, code or county is ever shown (THREAT_MODEL S32).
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
continues where the flow was: the voting wizard opens on the checks while the application is still
in progress. The marker is cleared when the application is rejected, held, already
registered, or gone after a demo reset.

To continue elsewhere, the checking step offers the **status code** (the application id and status
token) with a copy button. It notes that anyone who has the code can follow the application and
collect its enrollment code, so keep it private until the passkey exists. "Continue an application"
on the form takes such a code. If the county doesn't recognise a pasted code, the page says "No
application matches this status code: check the county and the code" and keeps the code filled in. It
doesn't claim the demo was reset.

**The voter's open elections** (first on `/vote/sign-in`, since Phase 5a the wizard's Choose
election step, checked every 15 s while visible). Federal's unsigned election list only
nominates candidates: at most 10 that claim OPEN. For each one, the browser:
- fetches federal's detail;
- verifies the manifest and every lifecycle record against the pinned federal key, as
  `/manage/election` does;
- lists the election only if its *verified* records say OPEN, with its title, voting window, manifest
  hash and record count;
- adds one line on the voter's own county tier (has it open, catching up, unreachable, or disagrees
  with federal).

An election that fails the check is listed as not verified, with the reason. Each open election
the voter may vote in has a "Vote in this election" button that opens the Ballot step and an
"Election status" link (Check my vote is linked below the list), with the note "Your ballot is encrypted in this browser and sent to your county,
state and federal servers at once." Since Phase 5a each also shows its year, its first contest with
the team names (verified manifest) and the per-year eligibility (above).

**The ballot steps** (first the page `/vote/ballot?county=&election=`, Phase 4b; since Phase 5a the
`BallotFlow` component in the voting wizard's Ballot and Receipt steps). The flow logic is a pure reducer in
`web/src/lib/ballot-flow.ts`, driven with the `@vs/voting-client` functions in the order the
simulator's `runVote` uses them, so `web/test` covers every transition. (The wizard validates the
county and election id from the link before it opens these steps.) The steps, each with its
heading focused:
1. **Checking your ballot.** `loadBallotContext` (§10.4): the alias, both manifests verified, the
   same manifest at the county and federal, federal's verified records OPEN, and every tier's
   newest ballot of the alias.
2. **Finishing your earlier ballot**, only when a tier is behind: the stored ballot is re-sent to
   all three (§10.4), with three lines like the confirmation lines.
3. **You have already voted**, when the alias has a ballot: Check my vote runs on it, and "Change
   my vote" is enabled only when all three tiers list it as current and the next `seq` is within
   `BALLOT_SEQ_LIMIT`.
4. **Create your voting passkey** on first use, then **Storing your voting passkey** until the
   state and federal have stored it (`GET /me/ballot` every 2 s while the page is visible).
5. **Make your choice** ("Change your vote" for a re-vote, which says that only the newest ballot
   counts). The choice is encrypted in the page.
6. **Your tracking code**: 13 groups of 4, in monospace with a copy button, shown **before** the
   two buttons "Cast this ballot" and "Audit (spoil) this ballot".
7. **Audit result**: the voting passkey signs the spoil, the page shows "The ballot really said
   <choice>" and each option's revealed 0 or 1, and three spoil lines follow the posts to the three
   tiers. "Encrypt again" makes a new tracking code with fresh randomness for the same choice;
   "Change my choice" goes back.
8. **Casting your ballot**, then **Your vote is confirmed**: the three confirmation lines, each
   naming the choice; mismatch lines in red with the report outcomes; and, once all three confirm,
   "Your vote has been confirmed across all 3 databases.", "Download my receipt", a Check my vote
   link and "Change my vote".

If the signing prompt fails because the voting passkey is gone, the page offers "Try again" and
"Create a new voting passkey (replaces the old one)". A page that can't go on says why: sign in
first; not registered; not open yet; closed; outside the voting window; the election could not be
verified; the server is older than the website (a 404 from `GET /me/ballot`); or two databases hold
different ballots under one number (`ballot_conflict`). A voter with no session is asked to sign
in, unless federal's verified records say the election is CLOSED or later: then the page says
"Voting in this election has closed.", since the county signed every voter out when it applied
CLOSED (§10.1).

The **security checklist** is visible on every step and updated live (`aria-live="polite"`). Its
15 checks, in order, each Not yet, In progress, Done or Failed:
- Signed in with your sign-in passkey;
- Federal's signed manifest checked against the federal key built into this site;
- Election key is the sum of the four trustees' keys, each with a proof;
- Your county holds the same manifest as federal;
- Anonymous alias for this election from <county>;
- Your ballots so far agree at <county>, <state> and Federal;
- Voting passkey for this election, separate from your sign-in passkey;
- Voting passkey stored at <county>, <state> and Federal;
- Choice encrypted in this browser: ElGamal on ristretto255;
- Proofs: each option is 0 or 1, exactly one choice per contest;
- Tracking code shown before you choose Cast or Audit;
- Ballot signed by your voting passkey: election, alias, ballot number and tracking code;
- one line each for the county, the state and Federal: signature checked against its pinned key;
  tracking code matches.

Nothing new is stored in the browser: no choice, randomness, alias, voting key or receipt goes to
`sessionStorage`, `localStorage`, IndexedDB or a cookie (a source test checks the ballot pages);
the existing voter session token is reused. Leaving the page aborts every cast and spoil retry.

**Check my vote** (`/vote/check?county=`, Phase 4b). The voter opens their receipt file (its three
confirmations are verified in the browser first: "Receipt verified in this browser") or types the
tracking code (`O` reads as `0`, `I` and `L` as `1`) and picks the county. "Check" asks the three
tiers (§10.5) and shows one line each: "Recorded ✓ (current, board #N)", "Replaced by a later
ballot", "Spoiled (audited, never counted)", "Not found", "Invalid signature ✗" (red) or "Did not
answer". No sign-in and no polling, and it works after close.

**The election wizard** (Simulated elections, Phase 5a, 2026-12-03; one step at a time since
2026-12-04). Its logic is in `web/src/lib/elections.ts` and, for the steps, the pure
`web/src/lib/election-wizard.ts` (node tests for both). It talks to the simulator (`/sim/status/v5` and the job
routes, §20; since Phase 5b `/sim/status/v6`, and the site never reads v5 any more) and checks
everything federal signs in the browser. Election and team names are
untrusted free text: rendered only as text, never in a URL or an interpreted attribute.
- **`/elections`, the list.**
  - **Demo year: <Y>**, from federal's `GET /demo-year` verified in the browser (§7), with
    **Start next year (<Y+1>)**. Its confirm dialog: "Start <Y+1>? Every open election closes, and
    everyone's registration expires: voters register again for <Y+1> (with the same passkey). This
    affects everyone using the demo. It cannot be undone; a demo reset returns to the calendar
    year." It posts `POST /sim/next-year` and is disabled while a job runs, or with "Start next year
    is off on this server" when federal reports `DEMO_YEAR_ENABLED` off.
  - **New election** → `/elections/new`.
  - A table of the simulator's elections, newest first: name (a link to its page) and id, year,
    teams, status ("federal says <state>", federal's unsigned list, labelled as its claim),
    turnout (federal's `/counts?election=` ballots over the three states' registered voters for the
    election's year, for the 10 newest elections), and a **Winner** column (Phase 5b; "In the
    next phase" before): "Counting" while federal says TALLYING; once CERTIFIED (for the 10
    newest elections), "federal says <team>" (or "federal says Tie") from federal's
    `GET /results`, every entry verified in the
    browser against federal's pinned key under one basis hash, federal's counted numbers summed,
    with " (n counties not counted by federal)" when some are disputed or withheld, else
    "Certified"; "–" otherwise. The table refreshes every 30 s while visible. Below 600 px wide
    each election becomes a stacked card (one labelled line per column), the Winner line included
    (before 5b that column was hidden there).
  - The running job's progress.
- **`/elections/new`, the form.** Pre-filled with a fresh Randomize draw (`drawElectionForm`):
  the name ("<year> Presidential Election"), then one row per option of the headline (first)
  contest: each required team with its name and percent, and each optional team with "Runs in this
  election", its name and percent. **Re-roll** draws again. Validation is live and shared with the
  simulator (`electionFormIssues` in `@vs/shared`): the name and team names within their bounds (§7),
  team names unique, percents whole numbers of at least 1, "Total: N%" exactly 100. Each error sits
  next to its field (`aria-describedby`). **Create** posts `POST /sim/elections`, shows the job's
  progress and opens the election's page (`/elections/view?election=<id>`, no step, so it lands
  on its default step, Setup) as soon as the job knows its id. Since 2026-12-04 this page is the
  wizard's **step 1**: above the form, the same step bar as an election's page, with Create in
  progress, the other seven pending and none of them a link; the form's heading is "Step 1 of 8:
  Create" and the tab's title "Create · New election · VotingSystem".
- **`/elections/view?election=<id>&step=<step>`, one election, one step at a time** (since
  2026-12-04; before, one long page whose sections appeared by state). An id that isn't valid
  shows "This election link is not valid". The page is keyed by the election only, so moving
  between steps never remounts it: its polls and state stay. From top to bottom, on every step:
  1. the **header**: the election's name as the h1, then its id, year, teams and the **state**
     badge from federal's signed records checked in the browser ("not verified yet" before), with
     the note that the name and teams are the simulator's until federal's signed manifest is
     verified here; the not-deployed notice and the load-error alert sit below it;
  2. the **step bar**: `ProgressSteps` in compact mode with its `nav` option (aria-label "Election
     steps"), the eight steps in order. Each mark is a glyph and a word, never colour alone, with
     the step's detail for screen readers only. A reachable step is a real link (the site's router,
     so it pushes history and the browser's Back works); an unreachable one is plain text. The step
     **shown** below carries `aria-current="step"`, a thick underline bar (`--accent`) and bold
     text, and is not a link; it is marked separately from the marks, so a done step being viewed
     still reads as done (in this bar "In progress" means where the election is, and loses the
     voting wizard's underline). The bar wraps at phone width (390 px, no sideways scroll);
  3. the **step**: its h2 "Step N of 8: <name>" (`tabindex="-1"`), a lead paragraph and its
     content (below). Until the step can be chosen it shows "Reading this election's signed
     records…";
  4. one polite live region for the simulator's starts (below);
  5. the **footer**: the ready note, **Back** and **Next** (below);
  6. **Behind the scenes**: Election status (for this election), Election admin, County registrar,
     and Become a registrar or election admin (Staff roles).

  **The eight steps** and what each holds (the panels are unchanged from Phase 5b; the sections
  that `electionSections` in `lib/checks.ts` shows by verified state are now spread over the
  steps):
  1. **Create**: done on every election's page ("The election exists.") and never a link there
     (a link would start another election); shown, it says the election has been created and
     links New election.
  2. **Setup**: the setup checklist, each step checked off **only from data verified in this
     browser** against the pinned federal key, never from the job's text: Election created
     (record 1), Key ceremony started (record 2), Trustee keys and proofs: N of 4 (each proof of
     knowledge checked in the browser), Signed manifest (verified, with its name, year and teams),
     Every state and county follows: N of M (each tier's own signed record from
     `/election-status`), Voting open (record 3, with how many follow); then the manifest check
     text and the running setup job as a live note.
  3. **Register voters**: "Simulated voters registered for <year>: N of T" (the v6 status's
     `voters`, which count only the demo's current year; for an election of another year a note
     says these voters are registered for the current year), **Simulate registration** with its
     **Scale**, and the running job.
  4. **Vote**: while OPEN, **Simulate voting** (`{electionId}`) and **Vote yourself** (the voting
     wizard with `?election=`); once closed, "Voting has closed."; before OPEN, a note that both
     start once voting is open. Then, from OPEN on, **this election's turnout map** (`MapView`
     with `/counts?election=`, the flags' dashed outlines on top) and the **Cheating checks**
     panel.
  5. **Cheat (optional)**: never required. While OPEN or CLOSED before the count, **Simulate
     cheating** (`CheatPanel`, below); once the count has started (record 5), read-only: "The
     count has started, so the stored ballots can no longer be changed here." with "Cheating done
     in this election" from the v6 status ("No cheating was simulated in this election." when
     the list is empty), or, when the simulator's status does not list the election (or does not
     answer), "The simulator's list of the cheats done in this election is not available here.
     The cheating checks below come from the databases themselves." (never "no cheating"). Then
     the **Cheating checks** panel, so a flag appears where the cheat was done.
  6. **Close voting**: while OPEN, **Close voting** behind a confirm dialog ("Close <id>? Every
     database stops accepting ballots and each county deletes which alias belongs to which
     voter.", "This cannot be undone."); without the simulator, a note that the election admin
     can close it on the Election admin page. From CLOSED on: "Voting has closed" with "Federal's
     signed record 4 (Closed) is verified in this browser."
  7. **Count**: from CLOSED on, `CountPanel` (below); before, "The count is possible once voting
     has closed."
  8. **Results**: from TALLYING on (or record 5), `TotalsPanel` (below) with its Leading / Winner
     rules, then the **Cheating checks** panel; before, "The totals appear once the count has
     started."

  Cheat, Count and Results also show, below their content, the running simulator job that blocks
  them (another election's, or this election's vote); each election's own count and cheat jobs
  stay inside `CountPanel` and `CheatPanel`. Setup, Register voters, Vote and Close voting show
  the running job in their own panel.

  The panels the steps hold:
  - **Cheating checks** (from OPEN on): the two flags of §11.4, computed in the browser: each
    flagged county with "Flag 1: more votes than registered" and its reasons, "Flag 2: the
    databases don't match" with the odd tier and the evidence list, then "Differ right now"
    (while open, a difference still inside the grace) and "Not fully checked"; the note
    "Computed in your browser from public data: each database's ballot and roster counts and its
    reconcile snapshot". The turnout map on the Vote step carries the flags' outlines;
  - **Simulate cheating** (OPEN or CLOSED, before the count; off with a note when the simulator
    has no cheat callback, the election already has 10 cheats, or a job runs): its intro ends
    "then watch the cheating checks below flag it and the Count step catch it"; a radio group of
    the three methods (A county stuffs ballots, A county tosses ballots, A state edits stored
    ballots), each with what it does and what should catch it; the county grouped by state
    ("Whose ballots (the state's copy is changed)" for an edit); the team (stuff and edit, the
    verified team names); "How many ballots (1–50)"; errors next to their fields. **Simulate
    cheating…** opens a confirm dialog, "Write into <tier>'s database?", with "This writes
    straight into <tier>'s database, as a dishonest insider would. Only a demo reset undoes it.",
    then posts `POST /sim/cheat` (§20). Below, "Cheating done in this election" (from the v6
    status, for example "12:03 · Dallas County stuffed 12 ballots for Blue Herons (12 written)")
    and the running job;
  - **Count** (`CountPanel`, from CLOSED on): at CLOSED "A trustee lies in the count" (None, or a
    trustee by name) and **Count**, which posts `POST /sim/count` (§20), with a note on what it
    does. From TALLYING on, checked-off steps, each **from data verified in this browser**: Count
    started (record 5); "Count basis: <a> agreed, <t> two of three, <w> withheld (signed by
    federal, checked here)" with each county's line ("all three databases agree"; "two of three
    agree; <tier>'s database is the odd one (12 ballots there, 9 in the two that agree)", both
    ballot counts always shown, or why the odd one wasn't observed; "withheld — no two databases
    agree" and the other reasons); "Trustees' decryption shares: N of 4 (every proof checked
    here)" with any refused upload ("The Team A observer's first upload was refused: the share for
    Dallas County, President, Blue Herons has no valid proof. Nothing of it was stored.");
    "Results published: N of 19 (signatures checked here)" with every tier's results grouped
    Federal and by state; and Certified (record 6);
  - **Totals** (`TotalsPanel`, from TALLYING on, once at least one county is counted; before that
    "Totals appear once the databases' results are verified (N of 19 so far)"): the popular vote
    with each team's votes and the headline (§12 step 7: "Leading: <team>" until record 6 is
    verified and every county is counted or withheld, then "Winner: <team>" or "Tie"; "No county
    could be counted: every county was withheld (<reasons>)." when none could be), the counties
    left out and why, **State winners**, **County results side by side** (county, state and
    federal cells, each with its numbers and a mark: identical ✓, disputed, differs ✗, withheld
    or not yet), the map coloured by winner with the flags on top, and the line compared with the
    simulator: "Counted <c> ballots: <s> chosen by simulated voters, <u> cast by simulated voters
    whose choice the simulator did not record, and <p> cast by people on this site." (a negative
    remainder says "… fewer than the simulator cast: see the cheating checks"), or "The
    simulator's own tally appears after its Count job." Only these aggregate numbers are compared,
    never a per-team split. At phone width the side-by-side and state tables stack as cards, one
    labelled line per cell.

  **Marks, details and reachability** (`electionWizardSteps` in `lib/election-wizard.ts`). Every
  input is what this browser verified (federal's records and manifest against the pinned key, the
  follower rows, record 5), plus the simulator's v6 status for two things only: the registered
  count and the cheats list (§20).

  | Step | Reachable (a link, a Next target) | Done when | Detail |
  |---|---|---|---|
  | Create | never on an election's page | always | "The election exists." |
  | Setup | always | every setup step is done (verified OPEN and every follower follows) | "A setup check failed in this browser" / "Every setup check verified in this browser" / "N of M setup checks verified" |
  | Register voters | once Setup is done, and stays so once Setup was seen done on this page | the election's year has at least one registered simulated voter, or the election is CLOSED or later | "N simulated voters registered for <year>" / "Voting has closed" / "No simulated voters registered for <year> yet" / "Simulated voters: not known" |
  | Vote | from OPEN on | from CLOSED on | "Voting has closed" / "Voting is open" / "Opens after setup" |
  | Cheat (optional) | from OPEN on | a cheat was done, or the count started | "N cheats" / "skipped" (count started, none done) / "Closed; the cheats done are not known here" (count started, the simulator's list unknown) / "Optional" / "Optional, once voting is open" |
  | Close voting | from OPEN on | from CLOSED on | "Voting closed (federal's record 4 verified)" / "Voting is open" / "After voting opens" |
  | Count | from CLOSED on | CERTIFIED (record 6) | "Certified (record 6 verified)" / "Counting (record 5 verified)" / "Ready to count" / "After voting closes" |
  | Results | from TALLYING on (or record 5) | CERTIFIED | "Final: certified" / "Not final yet" / "After the count starts" |

  The marks, in order: a failed step is **Failed** and no step after it is in progress (as in
  the setup checklist); a done step is **Done**; the first step not done is **In progress**,
  except Cheat, which is optional and never the step the election is at; every other step is
  **Pending**. **Held** is never used here. The Register latch (`setupSeenDone`) keeps Register
  voters reachable when one state or county misses a poll; Setup's own mark stays live.

  **Which step is shown.** The URL carries it as `&step=` (`electionPagePath(id, step)`), with
  the ids `create`, `setup`, `register`, `vote`, `cheat`, `close`, `count` and `results`.
  - A valid step in the URL is shown when it is reachable, or when it is the step already on
    screen. An absent, unknown or unreachable one becomes the **default**, written into the URL
    with history replace (so `?step=count` on an OPEN election becomes `&step=vote`).
  - The default: unverified, DRAFT or KEY_CEREMONY → Setup; OPEN → Register voters when the
    year has no registered simulated voters (Setup when Register voters isn't reachable yet), else
    Vote; CLOSED and TALLYING → Count; CERTIFIED → Results. The list's links and Create carry no
    step, so they open the default.
  - The default is chosen only once the page knows enough (`defaultSettled`): at once when the
    federal tier is not deployed in this build; else after a verified federal detail, or after 3
    failed federal polls in a row (one failure is not enough). For OPEN it also waits for the
    simulator's status (or its failure, or a build without the simulator), and, while Register
    voters is not reachable, for one more federal poll, so one follower missing the first poll
    doesn't make the default Setup.
  - **No auto-jump.** Only the user moves the wizard: a reachable step in the bar, Back, Next or a
    "Go to" button, each pushing history. A verified change that makes a later step possible
    (setup done, voting closed, the count started, certified) enables Next and shows a **ready
    note** in a polite live region (remounted per step, so only a change while viewing is
    announced), and the page stays where it is. Each note says only what is true now: on Setup
    "Setup is complete: every check is verified in this browser."; on Register voters, Vote, Cheat
    and Close voting "Voting has closed: federal's record 4 is verified in this browser, so the
    count can start." at CLOSED, "The count has started: federal's record 5 is verified in this
    browser." once it has, and "The election is certified: federal's record 6 is verified in this
    browser." at CERTIFIED; on Count the certified note. When the note's step isn't Next's, it
    adds a **Go to <step>** button (for example Go to Results).
  - **Back** ("Back: <step>") goes to the nearest reachable earlier step; there is none on Create
    or Setup (Create is never reachable). **Next** ("Next: <step>") goes to the following step; on
    Cheat it reads "Skip cheating" until a cheat was done, then "Next: Close voting"; there is none
    on Create or Results. While the next step isn't reachable, Next is disabled with its reason
    below it (`aria-describedby`): "Register voters opens once every setup check is verified in
    this browser."; for Vote, Cheat and Close voting "Available once voting is open: federal's
    signed record 3, verified in this browser."; for Count "… once voting has closed: federal's
    signed record 4 …"; for Results "… once the count has started: federal's signed record 5 …".
  - **Focus and title.** When the shown step changes from one step to another, focus moves to the
    step's h2 (the `h2[tabindex="-1"]:focus` rule); never when the first step appears, since the
    page's h1 already has focus. The tab's title is "<step> · <election> · VotingSystem" (the h1
    stays the election's name).

  **The simulator's starts** (Simulate registration, Simulate voting, Close voting) live at page
  level, so a start that fails after the user moved to another step still reports it. Their errors
  are named by action ("Simulate registration did not start: …", and a bad Scale) in one polite
  live region below the step.

  Every poll stays at page level (`useSimStatus`, `useElectionChecks`, `useCountData` and the
  detail poll), so every mark stays live whichever step is shown, and the wizard adds no polling.
  The page polls, while visible, the election's detail every 5 s; the cheating checks (every
  tier's `/counts` and `/reconcile/summary`, which also feed the turnout map) every 10 s while
  voting is open and every 30 s after, plus the flagged counties' `/alerts`; and while TALLYING,
  federal's count view and every tier's `/results` every 10 s, once CERTIFIED every 60 s until every
  tier's results are complete, then not at all.
- Errors, as before: on a 429 the page keeps the last status with a "Refresh paused" note; a
  simulator whose status fails the site's schema, or answers 404 on `/sim/status/v6` (since Phase
  5b; an older server), shows "The simulator answered in a format this site does not understand",
  not "not answering".

**Staff roles** (`/manage/dev`; until Phase 5a **Dev options**, which also held the job buttons,
now on the election wizard's pages). It reads `GET /sim/status/v6` (v5 before Phase 5b) and
appears whenever the simulator answers (§20): locally with `npm run demo`, and on the public site when the build has an
API origin.
- **The simulated registrar.** Whether the automatic simulated registrar is on, waiting for setup
  or off; the last pass and the totals since the simulator started, as counts only (approvals,
  codes issued, counties skipped), and the last problem as a tier and an error code. It replaced
  the Approve pending registrations button.
- **Become a registrar** (pick a county) and **Become election admin** show the one-time code once,
  with:
  - a copy button and its expiry;
  - the next steps: `/manage/enroll`, then `/manage/registrar` or `/manage/admin`. The enroll link
    opens a new tab, and the panel says to copy the code first.

  The code is never put in a URL, storage or a log. The panel shows how many such accounts were given
  and how many remain, and that every action of one is recorded under its id.
- **On the public site** it says that everything here is shared by everyone using the demo and
  lists "Limits on this shared demo".

**Nested paths on Pages.** The site ships no `_redirects` and no `404.html`. With neither, Cloudflare
Pages serves `index.html` for every path, and the module script loads from an absolute `/assets/...`
path, so `/elections/view` and the other nested pages load directly. A test pins all three facts.

**The map** shows the three states' outlines, the 15 counties in colour and their neighbours in
grey for context, drawn as inline SVG from US Census Bureau county shapes (public domain). The
shapes are converted once by a script and committed as a generated file, so the site loads nothing
from other origins and the CSP stays as it is. Since Phase 5a the map is on **each election's
page**, coloured by that election's **turnout** (built in Phase 4b, then on the home page for the
newest election), because per-team counts stay sealed until the count; on the Results step the
same map is coloured by the winning team (Phase 5b, below). Each county is keyboard-focusable and
labelled, and a table lists the same numbers for screen readers.

**Winner colours and cheating flags** (Phase 5b). The Totals map (`winnerColouring` in
`lib/totals.ts`) fills each county by its winner in the headline contest: team colour tokens by
the team's position on the ballot (`--map-team-1` to `--map-team-3`, and `--map-team-4` for any
later team), `--map-tie` for a tie, `--map-withheld` for a withheld county, and the existing "none"
fill for no result yet or no ballots. Never colour alone: each county's text says it ("Blue Herons
won (41 of 80 ballots)", "tie between …", "withheld: no two databases agree"), and the legend
names each team with its verified name, plus Tie, Withheld and "No result yet" / "No ballots" when
they occur. The table adds a column per team. Both maps carry the cheating flags (`withFlags` in
`lib/map.ts`, §11.4): a `<g aria-hidden="true">` overlay drawn after the fills, per flagged county a
halo stroke (`--map-flag-halo`) under a dashed line (`--map-flag`: near-black in the light theme,
near-white in the dark, never red, so it shows on Team B's red), a legend item with an outlined
swatch "Dashed outline: flagged for cheating", a "Cheating flag" table column, and the
flag's short reasons in the county's text. The CSP's `style-src 'self'` means colours come only
from CSS classes (`.map-fill-team-1` … `.map-fill-team-4`, `.map-fill-tie`, `.map-fill-withheld`,
`.map-flag-halo`, `.map-flag-line`), never inline styles. The colours follow US election maps
(Patrick, 2026-12-04): Team A blue, Team B red, Team C gold (the usual third-party colour), ties
purple (split between red and blue). The tokens (light / dark): team 1 (blue) `#7fb2db` /
`#163a5e`, team 2 (red) `#f19090` / `#741d24`, team 3 (gold) `#f5cd47` / `#73590f`, team 4
`#d9d9d9` / `#3d4450`, tie `#ecdcf3` / `#634f84`, withheld `#bdbdbd` / `#4a4a4a`, flag `#15181d` /
`#f2f4f7`, flag halo `#ffffff` / `#14171c`. Blue and the tie purple also differ in lightness, so
blue, red, gold and tie stay apart under simulated deuteranopia and protanopia (CIELAB ΔE at
least 13 for every pair, checked when the colours were chosen). A test (`web/test/styles.test.ts`) checks in both
themes that the flag line or its halo contrasts at least 3:1 with every fill, the flag with its
halo, `--map-edge` with every team, tie and withheld fill, and that the team and tie fills are
distinct.

Turnout (`web/src/lib/map.ts`) asks every state, county and federal for `GET /counts?election=`.
It is the county's ballot count (else the state's, else federal's) divided by the registered
voters (the state's registry count, else the county's own; since Phase 5a those registered for the
election's year, §11.1). The colours reuse the registered-voter
scale: 0%, 1–20%, 21–40%, 41–60%, 61–80% and 81% and more; the text says the exact percent, and
"more ballots than registered voters" above 100%. The table lists County ballots, State ballots,
Federal ballots, Registered (state registry) and Turnout. Per-team numbers never appear.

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
- `/manage/election`, the simulator status, the register flow (2–60 s, above), the voting wizard's
  year (every 30 s) and open elections (every 15 s), the ballot's wait for the voting passkey
  (every 2 s), the elections list (every 30 s), an election's page (its detail every 5 s; since
  Phase 5b its cheating checks and map every 10 s while open and 30 s after, and its count data
  every 10 s while tallying and 60 s once certified until complete) and `/manage/admin`'s count
  view (every 10 s) poll only while the page is visible
  (`document.visibilityState`), in every mode; returning to the tab polls at once.

## 16. Repo layout (npm workspaces)

```
config/jurisdictions.json        states, counties (FIPS, population), ports, origins, tier public keys,
                                 trustees, ballot template; the six-tier test fixture lives beside it
packages/crypto/                 pure TS, no I/O, browser + Node; tsconfig forbids Buffer/TextEncoder/WebCrypto
  src/ledger/                    JCS, hashes, tagged Ed25519, board chain, tracking code, reconcile hashes,
                                 the cast and spoil challenges and confirmation signatures (cast.ts);
                                 keyed.ts (2026-12-04): KEY_TAGS, HKDF tier subkeys, HMAC, the
                                 keyed enrollment-code hash
  src/passphrase/                @vs/crypto/passphrase (2026-12-04): the Argon2id passphrase seed
                                 (sync and async), the passphrase public key and its check, the
                                 enrollment proof payload, sign and verify (§6)
  src/ballot/                    ElGamal, proofs, ballot encrypt/verify/audit, tally and decryption
  src/election/                  manifest build/sign/verify (versions 1 and 2), lifecycle records and
                                 chain checks, the demo-year record (demo-year.ts: sign, verify,
                                 evaluateDemoYearRecords), Phase 5b's count basis (count-basis.ts:
                                 sign, checkCountBasis, share targets, verifyTrusteeShares,
                                 decryptCountyResult, verifyResultEntry) (@vs/crypto/election; used
                                 by tiers, the browser, the simulator and tools/trustee)
packages/shared/                 zod schemas: config, API bodies, manifest, ballot, confirmation, board
                                 entries, alerts, reconcile, voting (voting.ts), the simulator's
                                 formats; log-redact.ts (redactLoggedUrl, used by the tiers' request
                                 logs and the front proxy); Phase 5a: year.ts (calendarYear in
                                 America/Chicago, effectiveYear, manifestYear), labels.ts (the
                                 bounds of names), demo-year.ts and sim-form.ts (the New election
                                 form, its validation and the Randomize draw); Phase 5b: count.ts
                                 (the count's formats, the two-of-three rule decideCountyOutcome,
                                 totalsFitStyle, resolveCountyResult, compareWithSimulated);
                                 2026-12-04: passphrase.ts (the rules, texts, KDF constants and
                                 bounds, the key and proof schemas) and 12- or 16-character codes
                                 in codes.ts; Node-only helpers under @vs/shared/node
packages/identities/             deterministic fake identities (regulars, cross-state movers, namesakes)
packages/voting-client/          @vs/voting-client (Phase 4b): the one ballot library for the website,
                                 the simulator and the e2e tests; browser-safe, stores nothing. Loads
                                 and verifies the ballot (context.ts), the voting key, encryption and
                                 audit (prepare.ts), the cast to all three tiers and the confirmation
                                 checks (cast.ts, confirm.ts), mismatch reports, spoils, Check my
                                 vote, receipts, the catch-up of a lagging tier (sync.ts), the retry
                                 schedules and runVote, the whole flow in one call
packages/server-core/            Fastify app, env config, pg pool, migrations (+ common SQL), board store,
                                 tier identity/binding, tier request signing, signed peer client,
                                 CORS, rate limits, reconciler, BackgroundLoop; auth/ (passkeys,
                                 sessions, codes; since 2026-12-04 passphrase-keys.ts,
                                 proof-challenges.ts and the AuthHooks); lifecycle/ (election store, follow loop,
                                 per-tier status, the demo year: demo-year.ts, Phase 5a); voting/ (@vs/server-core/voting, Phase 4b: the
                                 shared intake, totals, confirmations, spoils, Check my vote, the
                                 alias lookup (alias-ballots.ts), mismatch reports, the roster, the
                                 voter-signature checks (voter-sig.ts), the stored-row check
                                 (stored.ts), the election gate and the locks); count/
                                 (@vs/server-core/count, Phase 5b: the count loop at every tier,
                                 store.ts, the basis re-check recheck.ts, step.ts, GET /totals and
                                 GET /results in routes.ts); signed-tier.ts (tier-signed GETs exempt
                                 from per-client limits)
services/county/                 applications (per year, renewal, recover-account), registrar routes,
                                 sync with the state, code-events.ts (the code-cancelled hook,
                                 2026-12-04); voting/ (Phase 4b: aliases, GET /me/ballot,
                                 the voting key, the roster push loop, and the close hook that
                                 deletes the alias links)
services/state/                  DMV seed and check, registry (per year), fingerprints, sync with federal
services/federal/                fingerprints and flags; elections/ (lifecycle admin routes; Phase
                                 5b: count.ts with start-count, shares and certify, gather.ts for
                                 the look at every tier, count-view.ts for GET
                                 /elections/:id/count); demo-year.ts (POST /demo-year, Phase 5a)
services/launcher/               starts every tier instance in config (dev); only its CLI reads .env
                                 (the demo uses it as a library and never does)
web/                             the SPA (Phase 5a): Vote, the voting wizard (VoteWizardPage,
                                 lib/vote-wizard.ts, reusing register-flow.ts and the BallotFlow of
                                 BallotPage.tsx), code enrollment and Check my vote; Simulated
                                 elections, the election wizard (ElectionsPage, NewElectionPage,
                                 ElectionWizardPage, lib/elections.ts; one step at a time since
                                 2026-12-04: lib/election-wizard.ts); lib/demo-year.ts (the year
                                 verified in the browser); Behind the scenes (admin, registrar,
                                 election status, Staff roles, staff enrollment); the county map
                                 (generated SVG shapes); Phase 5b: lib/flags.ts, lib/count.ts,
                                 lib/totals.ts, lib/cheat.ts, lib/checks.ts and the CheatingChecks,
                                 CheatPanel, CountPanel and TotalsPanel panels; 2026-12-04: the
                                 enrollment passphrase (lib/passphrase.ts, passphrase.worker.ts,
                                 passphrase-runner.ts, PassphraseFields, PassphraseEntry)
db/                              plan.ts + bootstrap.ts: emit bootstrap SQL (roles, databases, grants);
                                 schema/: the generated schema of each tier type (county, state, federal)
tools/keys/                      keys:generate (tier keys and K_states)
tools/admin/                     admin:bootstrap (first registrar's or election admin's code; loads the
                                 tier key to hash it, 2026-12-04)
tools/e2e/                       cross-tier end-to-end tests (all six tiers in-process); exports its
                                 cluster harness as @vs/e2e/harness; votes through @vs/voting-client
tools/test-harness/              npm test: embedded throwaway Postgres + every workspace's tests;
                                 @vs/test-harness/postgres is shared with the demo
tools/trustee/                   trustee:keygen, trustee:check and (Phase 5b) trustee:decrypt
                                 (decrypt.ts, decrypt-main.ts; @vs/trustee/decrypt for the
                                 simulator) (keys stay off-server)
tools/verifier/                  independent verifier (packages/crypto only)
tools/simulator/                 test-controls service (127.0.0.1:8700), run inside the demo, local or
                                 public mode: New election and Randomize (create.ts), simulated
                                 registration with renewal (register.ts), the automatic simulated
                                 registrar (approve.ts, auto-approve.ts), my-code, the DMV check-in
                                 and recovery check-in (check-in.ts), Start next year (next-year.ts)
                                 and the demo year (demo-year.ts), become-registrar/admin, voting
                                 (vote.ts, through @vs/voting-client) and close; Phase 5b: Count
                                 (count.ts) and Simulate cheating (cheat.ts, through the demo's
                                 callback); status v6 with the frozen v5, v4 and v3 projections
                                 (status-v5.ts, status-v4.ts, status-v3.ts) (built). Imports no
                                 database code
tools/map/                       npm run map:generate: Census county shapes → web's generated SVG (built)
tools/schema/                    npm run schema:generate: migrations → db/schema/*.sql and docs/SCHEMA.md,
                                 read back from the PostgreSQL catalog (§13.3)
tools/demo/                      npm run demo: local embedded Postgres + all tiers + simulator + Vite;
                                 npm run host (--hosted): the same without Vite, plus the front proxy
                                 (proxy.ts), the storage guard and the hosted env (built, §17); its
                                 hosted e2e votes through @vs/voting-client; Phase 5b: cheat.ts, the
                                 Simulate cheating callback (demoCheats, §17, §20)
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
  - `trustees/sim-*/`: the share files of simulated elections, and since Phase 5b the
    `<trustee>.shares.json` files the Count job writes next to them;
  - `keys/`: the tier keys, created if missing.
- **First run.** The first run initializes the cluster, applies the real bootstrap plan and
  migrations, and prints a ready line after about 15–20 s. Later runs reuse the data.
- **Isolation.** It never reads `.env`. From the inherited environment it strips every database
  URL, signing key, test URL, `STATES_FP_KEY`, `VS_CONFIG_PATH` and `VS_KEYS_DIR`, so nothing in
  the shell can point a tier at another database. It then forces each tier's local URLs,
  `VS_WEB_MODE=dev`, `VS_PEER_MODE=dev`, `RATE_LIMIT_MULTIPLIER=1000` and (Phase 5a)
  `DEMO_YEAR_ENABLED=true`, plus faster sync
  intervals that the shell may override (since Phase 4b also `ROSTER_PUSH_INTERVAL_MS=2000`).
  `BALLOT_SEQ_LIMIT` is not set, so re-votes are unlimited locally.
- **What it starts.** In order: PostgreSQL, the 19 tiers through the launcher, the simulator on
  `127.0.0.1:8700` (`SIM_PORT`), and the Vite dev server on `localhost:5173`. `--no-web` and
  `--no-sim` skip the last two. The simulator runs in local mode (§20); since 2026-12-02 its
  my-code and become-registrar/admin routes work locally too, and since the site restructure its
  automatic simulated registrar runs in both demos.
- **The cheat callback** (Phase 5b, `tools/demo/src/cheat.ts`, `demoCheats`). Both `npm run demo`
  and `npm run host` hand the simulator a third in-memory callback, the one Simulate cheating
  writes through (§20), so the simulator itself still imports no database code. It plays a
  dishonest insider with database rights and control of the server:
  - it connects as the target tier's **owner** role (`MIGRATION_DATABASE_URL_<TIER>` from the
    demo's own secrets: NOSUPERUSER, table owner, connection limit 2, statement timeout 5 s), one
    connection per cheat, closed afterwards; a tier uses its owner role only for migrations at
    start;
  - it signs the board entries it writes with the tier's own key from `keys/`;
  - it refuses any election whose id doesn't start with `sim-`, a tier that isn't the county
    (stuff, toss) or the county's state (edit), and an election that tier doesn't hold as OPEN or
    CLOSED (`too_late`); its write takes the tier's election lock first, so it never interleaves
    with the tier applying record 5;
  - it also takes federal's **count-look lock** (`COUNT_LOOK_LOCK_KEY`, §7) through federal's owner
    role (`MIGRATION_DATABASE_URL_FEDERAL`, one more connection) and re-checks that federal still
    has the election OPEN or CLOSED, holding the lock until its own write has committed, so a cheat
    never races Start the count. This is the demo keeping its story consistent, not an insider
    power; a 3 s lock wait answers `busy`;
  - its errors never pass through: the simulator sees only a fixed code (`not_simulator_election`,
    `unknown_tier`, `wrong_tier`, `too_late`, `no_manifest`, `unknown_option`, `no_ballots`, `busy`,
    `failed`), never database text, which may hold a URL. Nothing in it logs.

  The callback is passed in both modes, so on the public site any visitor can make it write, within
  the simulator's limits (§20, THREAT_MODEL R-27). Without the demo (the simulator as a library, or
  tests that leave it out) Simulate cheating answers 503 `cheat_unavailable`.
- **Measured** (19 tiers, 2026-12-01): about 2.5 GB for the Node processes, and 0.7–1.5 GB for
  PostgreSQL.
- **Stopping.** Ctrl+C (SIGINT), SIGTERM, SIGBREAK and SIGHUP (a closed terminal) all run the
  same ordered shutdown: simulator, Vite, tiers, then PostgreSQL through `pg_ctl stop -m fast`,
  bounded at 70 s. `--stop-on-stdin-end` does the same when stdin closes, for scripted runs. If a
  run didn't stop cleanly and port 8690 is still busy, the demo names the leftover PostgreSQL
  process and how to stop it.
- **Reset.** `npm run demo -- --reset` lists what would be deleted, and `--reset --yes` deletes
  `demo-data/`, `sim-data/` and `trustees/sim-*`. Reset never starts anything, refuses while
  `postmaster.pid` exists, and never follows a link out of the repo. Since Phase 5a a reset also
  returns the demo to the calendar year, because the demo-year records lived in the deleted
  databases (§7).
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
  `ELECTION_LIMIT=90`, `VISITOR_ELECTION_LIMIT=20`, `APPLICATION_LIMIT=2000`,
  `VISITOR_APPLICATION_LIMIT=1800`, (Phase 4b) `BALLOT_SEQ_LIMIT=20` (§6, §14) and (Phase 5a)
  `DEMO_YEAR_ENABLED=true`, so Start next year works on the public demo (§7). Defaults the
  shell may override: `LOG_LEVEL=warn`, `REGISTRATION_SYNC_INTERVAL_MS=1000`,
  `ELECTION_SYNC_INTERVAL_MS=5000` (since Phase 5b also every tier's count loop, §12),
  `ROSTER_PUSH_INTERVAL_MS=2000`.
- **Voting variables** (Phase 4b; `.env.example` lists them for `npm run dev`):
  - `BALLOT_SEQ_LIMIT`: the highest `seq` an alias may cast (§10.6); unset means no limit. It must
    be the same at every tier;
  - `ROSTER_PUSH_ENABLED` (default `true`): the county's loop that retries roster entries its state
    or federal hasn't stored yet (§10.1). The e2e harness sets it like its other background loops;
  - `ROSTER_PUSH_INTERVAL_MS` (default 5000): how often that loop runs.
- **`DEMO_YEAR_ENABLED`** (Phase 5a, default `false`; `.env.example` documents it): accept
  federal's signed demo-year records (§7). Both demos force it on; never set it in a real
  deployment. With it off, every tier ignores stored records and uses the calendar year, followers
  apply none, and federal refuses `POST /demo-year` with 409 `demo_year_disabled`.
- **Visitor multiplier.** `--visitor-rate-multiplier <n>` (integer 1–100, default 1) scales every
  per-visitor limit at the tiers, the front proxy's per-client budget and the simulator's
  per-client limits; the simulator's global limits stay as they are. It is for a class behind one
  NAT address.
- **What the bounds mean.** Visitors can hold at most 20 elections, filled in about 1 hour at 20
  per hour, and that never touches Randomize election's room. Randomize and New election together
  need about 70 runs (about 5.8 hours at 12 per hour) to reach 90. Visitors fill at most 1800
  applications per county and registration year at 60 per 10 minutes, about 5 hours per county
  (counties in parallel), while Simulate registration keeps working. Since the year can move at
  most 5 years past the calendar year, a county holds at most 6 years of applications. Start next
  year runs at most 4 times an hour through the simulator for all clients together, and at most 4
  times an hour for all visitors who call federal's `POST /demo-year` directly as an admin; either
  way the demo can't move more than 5 years ahead before a reset. Registrar and admin grants run out after 500 (about 8.3 hours at 60
  per hour). After that the panel says so, and the operator resets the demo. Voting (Phase 4b):
  in each 10 minutes, visitors together can store at most 200 voting keys and 200 spoils per
  county, 300 ballots per county at each tier and 50 mismatch alerts per tier (§6); one voter can
  cast at most 20 ballots per election and make at most 10 voting keys. The simulator's traffic is
  local, so these budgets never stop Simulate voting. The storage guard (below) stays the
  backstop. `GET /me/ballot` still writes while the guard refuses POSTs: one small alias row per
  voter and election.
- **The front proxy** (`tools/demo/src/proxy.ts`, port 8790) is the only door from the tunnel to
  the demo. It routes the paths in §3 and refuses everything else. It routes by prefix, so Phase
  5a's new routes (`/api/.../demo-year`, `/api/county/<id>/applications/<id>/registration`, the
  new `/sim/...` routes) needed no proxy change, and every new `/sim` body fits the 16 KiB limit;
  the hosted e2e checks they pass. Phase 5b's routes (`/sim/status/v6`, `/sim/count`,
  `/sim/cheat`, `/api/federal/elections/<id>/count`, `/api/<tier>/results`,
  `/api/<tier>/reconcile/summary`) needed none either, and the hosted e2e runs them through it. Its checks, in order:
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
  query strings, header values, client addresses, codes and tokens. Since Phase 4b every path
  segment of 22 or more base64url characters (a tracking code, an alias, a credential id) becomes
  `:redacted`, with the same function the tiers' request logs use (`redactLoggedUrl` in
  `@vs/shared`). Paths are then cut to 120 characters with anything outside `[A-Za-z0-9/_.:-]`
  replaced by `?`.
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
  a reset stop working. A reset also returns the demo to the calendar year (§7).
- **Updating, and the order it needs.** To update, stop the service, then `git pull --ff-only` and
  `npm ci`, then start it again. Migrations run when the tiers start. The website deploys from
  `main` on its own within minutes, but the server changes only when its operator updates it.
  When a change alters what the site and the simulator say to each other, update the server
  **first**. The site restructure is one such change: status v3, and Approve pending removed. The
  new simulator still serves the old site: it approves automatically, and the old Register page
  gets its code through `/sim/my-code`. But the new site can't use an old simulator: its Dev options
  say "The simulator answered in a format this site does not understand". So the change goes to a
  branch, the server is updated from that branch, and only then is it merged into `main`.
  Phase 4b is another such change, server first:
  - with the new server, the old site keeps working. Every tier change adds routes and tables;
    `/sim/status` still answers `vs-sim-status/v3` in the old shape (a vote or close job shows
    as no job), and the new site reads `/sim/status/v4`. `POST /ballots/spoiled` changed its body,
    but the old site never spoils;
  - with the new site and an old server, Dev options shows the format notice (404 on
    `/sim/status/v4`) and the ballot page says the server does not offer voting yet (404 on
    `GET /me/ballot`).

  Phase 5a is another, server first (branch `phase-5a`, then `main`). Against the new server the
  deployed site (0e245c0) keeps working for everything that existed before the update: every tier
  change adds routes, columns and tables; the shapes it parses (`ApplicationCreated`,
  `ApplicationStatusView`, `VoterRegistrationView`, `RegistrarQueue`, `ElectionList`,
  `ElectionDetail`, `TierCounts`, `MyBallotResponse`) are unchanged; `/sim/status` (v3) and
  `/sim/status/v4` are frozen projections of v5; `/sim/randomize`, `/sim/register`, `/sim/vote`
  and `/sim/close` with `{}` answer v4 job views; and its applications, which name no year and
  never check in, are approved by the 20-second fallback (§20). **The window**, until `main` is
  pushed, has known breaks, because the old site's schemas are strict and know only version 1
  manifests and the old rejection reasons:
  - an election created **and finalized** by the new server has a version 2 manifest, which the
    old site shows as not verified and its ballot page, `/manage/election` and Check my vote
    refuse (they embed the manifest schema). That includes a finalize from the old `/manage/admin`
    page. Elections finalized before the update keep working;
  - a renewal registered on the old site gets no code (it keeps its passkey), so the old flow ends
    at "No enrollment code yet"; its Sign in link works;
  - an application rejected `registration_year_passed` breaks the old site's status and
    registrar-queue parsing. A Start next year causes that, and so does the real calendar at
    midnight January 1st, America/Chicago.

  The rule: no New election, Randomize, finalize or Start next year in the window, and push `main`
  right after `/sim/status/v5` answers on the server, before January 1st. With the new site and an
  old server, the election wizard shows the format notice (404 on `/sim/status/v5`).

  Phase 5b is another, server first (branch `phase-5b`, then `main`), with no reset: the tiers run
  common migration 0009 and federal 0305 when they start, existing elections keep working, and a
  CLOSED election can be counted while its trustee folder still exists (§20). Then check
  `/sim/status/v6`, `/sim/status/v5`, `/sim/status/v4`, `/sim/status` and `/healthz` before
  pushing `main`. Against the new server the deployed site (bd3c087) keeps working: nothing it
  parses changed shape (§14, Compatibility); `/sim/status/v5` is a frozen projection of v6 in which
  a count or cheat job shows as no job (§20); and records 5 and 6 keep the version 1 record shape,
  which its bundled chain check accepts. Its election page treats any state after OPEN as closed
  and keeps the greyed-out "Coming in the next phase", its admin page shows TALLYING and CERTIFIED
  with the badge, verification and record table only, its ballot page says closed, and its
  Winner column stays "In the next phase", so a counted election shows gracefully, without count
  controls. With the new site and an old server, the election wizard shows the format notice (404
  on `/sim/status/v6`) and the count's reads answer 404. Phase 5b adds **no environment variable**:
  the count loops (federal's included) run on `ELECTION_SYNC_ENABLED` and
  `ELECTION_SYNC_INTERVAL_MS` (2 s in `npm run demo`, 5 s in `npm run host`), and the cheat
  callback is wired in code in both modes.

  The enrollment passphrase (2026-12-04) is another, server first (branch `passphrase`, then
  `main`), with no reset and **no new environment variable, key file or deploy step**: each tier
  derives its code-hash key from the signing key it already loads (§9). The tiers run common
  migration 0010 (all 19) and county 0105 (the 15 counties) when they start. Codes in flight (v1
  hashes) keep working until used or expired, existing applications are legacy registrations, and
  simulated voters get their seeds at their next application (§20). Then check `/healthz`,
  `/sim/status`, `/sim/status/v4`, `/v5` and `/v6`, a legacy registration and code enrollment from
  the deployed site, and that the new challenge route answers 400 `invalid_code` to a made-up code,
  before pushing `main`. **The window**: against the new server the deployed site (2024e92) keeps
  working for everything it did (§14, Compatibility); its applications carry no key, so their codes
  stay 12 characters and enroll alone. Its registrar page can't issue a code or run the older
  recovery for a registration that has a passphrase (409 `long_code_not_accepted`; only the new
  site and the simulator make such registrations, and the simulator sends the opt-in itself), and
  its approve of one shows no code. The new site against an old server is not supported.
  - **Key loading outside the tiers.** `npm run admin:bootstrap` now loads the tier's signing key
    (`TIER_SIGNING_KEY_<ID>`, else `keys/<tier>.key` in `VS_KEYS_DIR` or the default folder) and
    refuses a key that doesn't match the config, and so do the demo's bootstrap codes and access
    grants (`demoBootstrapCodes`, `demoAccessGrants` with the keys folder, one cached identity per
    tier). Before the deploy, check that every tier's key loads where `admin:bootstrap` runs.
  - **Rollback.** Once deployed, rolling back to d512388 is not supported: every code the new
    server issued is stored as v2, which the old code can't find (`invalid_code`), and the old
    routes would issue code-alone 12-character codes for registrations that have a passphrase key.
    Roll back only together with the site, and reissue codes. This belongs on the deploy checklist
    in `docs/OPS.local.md`.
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
6. **Phase 4b — voting. Done (2026-12-03).**
   - aliases, the per-election voting passkey and the roster, and the link deleted at close, with
     the voters' activity times set to the close time (§10.1);
   - the shared intake with sealed running totals (§10.3, §11.1);
   - the three-way cast and the 3-line confirmation naming the choice, with receipts and the
     client re-sending a ballot one tier missed (§10.4);
   - Check my vote, the Benaloh audit with a signed spoil, and re-voting (§8.5, §10.5, §10.6);
   - the ballot page and Check my vote on the website, on the shared `@vs/voting-client` (§15,
     §16);
   - Simulate voting and Close voting, and turnout on the map (§15, §20).
7. **Phase 5 — two wizards, the count, flags and the scorecard.** Split on 2026-12-03:
   - **Phase 5a — two wizards and per-year registration. Done (2026-12-03).**
     - the voting wizard at `/vote` and the election wizard (Simulated elections: the list, New
       election, a page per election with its setup steps, Vote yourself and its turnout map),
       with the staff pages under Behind the scenes (§15);
     - registration per year with renewal, the simulated DMV check-in, per-year dedup and
       fingerprints, and "Lost your passkey?" through the simulated registrar (§5, §6);
     - Start next year, a federal-signed demo-year record followed by every tier (§7);
     - editable election and team names in a version 2 manifest with the election's year, and
       eligibility by that year (§7, §10.1);
     - simulator status v5, with v3 and v4 frozen for older sites (§20).
   - **Phase 5b — the count, totals, cheating and flags. Done (2026-12-04).**
     - Count: Start the count with federal's signed two-of-three count basis, re-checked by every
       state and county; `trustee:decrypt` and the admin's share upload, verified at federal and
       again at every tier; signed per-county results at all three tiers; Certify (§7, §8.2,
       §8.6, §12), and the election page's Count section with every step verified in the browser;
     - Totals: the national popular vote decides, each state's winner is shown, county, state and
       federal results side by side, and the map coloured by winner (§15);
     - Simulate cheating with three methods through the demo's cheat callback (a county stuffs or
       tosses ballots, a state edits stored ballots) and a trustee lying in the count, and the two
       cheating flags (§11.4), with the roster-size check as flag 1;
     - simulator status v6, with v5 frozen for the deployed site (§20);
   - **The enrollment passphrase. Done (2026-12-04).** A mailed code needs the voter's
     passphrase too: the Argon2id passphrase key, the signed one-time challenge, cancellation
     after 5 wrong passphrases, 16-character 14-day mailed codes and keyed code hashes at every
     tier (§5, §6, §9), with the deployed site kept working (§14);
   - **next:** the attack scenarios marked Must in THREAT_MODEL as `npm run scorecard`, the
     scorecard against mail-in with real sources, and the How it's secured page (§15).
8. (Merged into 5–7: the simulator, the dashboard and the tally.)

**Should**
- Re-voting. **Done (Phase 4b).**
- Catch-up forwarder. **Partly done (Phase 4b):** the voter's client re-sends a ballot one tier
  missed (§10.4); the tier-to-tier forwarder (§11.3) is not built.
- Vote notices (outbox).
- Passkey recovery. **Done (Phase 2).**
- Roster-size check. **Done (Phase 5b)**, as cheating flag 1 in the browser (§10.1, §11.4).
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
the enrollment passphrase (2026-12-04) the full run had 2713 tests passing of 2716, 3 skipped on
Windows (2525 passing of 2528 after the step-by-step election wizard, 2493 after
Phase 5b, 2232 after Phase 5a, 1881 after Phase 4b,
1557 after the site restructure, 1447 after the hosting phase, 1270 after Phase 4a). The tests
skipped on Windows are POSIX file-mode checks for key, share and sim-data files. Tests never depend on the real
calendar year: they pin the clock (the e2e harness's `startAt`) or derive the year from it. Every test runs against the six-tier fixture (§3); only a few config tests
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
  - the intake rules in §10.3 one by one (Phase 4b, below);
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
- **Voting (Phase 4b, 2026-12-03):**
  - crypto and schemas: the cast and spoil challenges against hand-built bytes (every input
    matters, bad input refused), the confirmation payload and signature
    (`packages/crypto/test/ledger/cast.test.ts`), and every voting schema, including a receipt that
    can't carry a choice (`packages/shared/test/voting-schemas.test.ts`);
  - `@vs/voting-client` (`packages/voting-client/test`, a fake six-tier world in memory): loading
    and each manifest refusal, the voting key and its wait, encryption and the audit, the
    confirmation checks in order, the cast (503 retried with the same bytes, 429 `retry-after`,
    4xx final, mismatch reports only to tiers that confirmed, `SIMULATOR_RETRY` giving up after 8
    sends, abort, a cast confirmed at all three kept after an abort), spoils, Check my vote,
    receipts, and `runVote`, including a ballot the county missed being completed instead of
    re-encrypted, and two different ballots under one number refused (`ballot_conflict`);
  - the server (`packages/server-core/test/voting`, real test databases): every intake row of
    §10.3 in order, with the first failing step winning (`intake.test.ts`); totals byte-identical
    for any arrival order and decrypting to the active ballots (`totals.test.ts`); 20 parallel
    casts, parallel equivocation, a cast racing a spoil of the same `tc`, and a cast racing an
    applied CLOSED (`concurrency.test.ts`); spoils, including that nobody but the voter can spoil
    a ballot (S38, `spoiled.test.ts`); Check my vote (`check.test.ts`); mismatch reports (S34,
    `mismatch.test.ts`); the roster store and its triggers (`roster.test.ts`); an edited stored
    ballot caught by Check my vote, a re-vote and the reconciler's sweep (S03, `stored.test.ts`);
    plus the new grants (`privileges.test.ts`), `VisitorBudget` (`rate-limit.test.ts`), the three
    variables (`env.test.ts`), the re-snapshot rule (`reconciler.test.ts`) and the close hook inside
    the apply transaction (`lifecycle/follow.test.ts`);
  - the county (`services/county/test/voting-*.test.ts`): one alias per voter and election under
    10 parallel calls, the voting key (never in `passkeys`, a login passkey refused, replacement,
    the 10-key limit, rate limits, 503 `roster_not_stored` until the loop stores it), the close
    (links deleted with the count on the board, `VS004` before close for the app and owner roles,
    `VS005` after, voter session and passkey times set to the close time, registrar sessions
    untouched), and a log scan with no alias, voting key or tracking code
    (`voting-logging.test.ts`); the state and federal `POST /roster` (`roster.test.ts` in each);
  - the voting e2e (`tools/e2e/test/voting.e2e.test.ts`, 16 scenarios on the six-tier fixture):
    setup; one alias per voter and the voting key at all three tiers; a cast with three
    confirmations under the pinned keys; a quiet reconciler; a byte-identical replay; equivocation
    with an alert on each board; `out_of_order`; re-pointed, forged, bad-proof, wrong-style and
    revoked-key requests refused identically at all three; the audit and spoil; a re-vote with
    identical totals that decrypt to the active ballots; mismatch reports; federal down while a key
    is made; the expired window; the close (S24); a scan that no table holds a voter id with an
    alias or voting key; and no alias, voting key or tracking code in any tier log line;
  - the simulator: Simulate voting and Close voting with stub tiers (`tools/simulator/test/vote.test.ts`,
    `close.test.ts`), the frozen v3 status (`status-v3.test.ts`), and the simulator voting e2e
    (`tools/simulator/test/voting.e2e.test.ts`): Simulate voting with the tiers agreeing, a second
    run casting nothing, Close voting deleting every link, the v3 status parsing throughout, and no
    secret in the log;
  - the hosted e2e: a visitor votes through the front proxy, and the three confirmations verify
    under the pinned keys; the proxy tests check that the voting routes are forwarded, that a
    forged `x-vs-*` header never reaches a tier, and that no tracking code, alias or credential id
    is logged;
  - the website (`web/test`): every ballot-flow transition, including the sync step and the
    conflict block, the confirmation lines, the re-vote rule and the checklist
    (`ballot-flow.test.ts`); the voting adapters and every error text (`voting.test.ts`); Check my
    vote input (`check-vote.test.ts`); a source scan that the ballot pages use no browser storage
    (`ballot-storage.test.ts`); and the routes, the turnout map and the v4 simulator client.
- **Phase 5a (2026-12-03), per-year registration and the two wizards:**
  - shared contracts (`packages/shared/test`): `year.test.ts` (the America/Chicago year boundary,
    a DST date, `effectiveYear`, `manifestYear`), `labels.test.ts` (every bound: empty, edge
    spaces, NFD, 40/41 code points with an astral emoji counted once, tabs, newlines, bidi
    overrides, zero-width and other ignorable characters, U+2800, a leading combining mark, no
    letter; case-insensitive and look-alike duplicates; both configs' template names pass),
    `manifest-v2.test.ts`, `demo-year-schemas.test.ts`, `sim-form.test.ts` (a seeded draw is
    reproducible, percents are whole numbers of at least 1 that sum to 100, Team C about one time
    in three, every form issue), `sim-v5-schemas.test.ts` (every v5 shape, and fixtures of the
    0e245c0 v3 and v4 documents still parsing), plus additions to the template, election and
    registration schema tests;
  - crypto: version 2 manifests (renamed teams accepted, a structure change refused, a renamed
    version 1 still refused) and `demo-year.test.ts` (sign and verify, the hash, tag separation
    both ways, forged, out-of-order, equal, lower and too-far records);
  - migrations and grants: `registration-year-migration.test.ts` at county, state and federal
    (legacy rows become 2026; the per-year uniques; an insert without a year refused), the schema
    tests, and `privileges.test.ts` (`demo_year_records` append-only, `VS006` for an equal or lower
    year for the app and owner roles);
  - the server: `lifecycle/demo-year.test.ts` (the follower: applies verified records with board
    entries; refuses forged, tampered, conflicting, lower-year and too-far records, and every record
    with the flag off; a replay changes nothing; `GET /demo-year` and its signed-follower
    exemption), follow tests (the year sync first; v2 manifests with renamed teams applied, with
    bad labels or another structure refused), per-year counts, federal `demo-year.test.ts` (every
    refusal in order, one record from concurrent posts, the visitors' bucket), per-year
    fingerprints, the state's `registry-year.test.ts`, and the county's
    `registration-year.test.ts` (apply with and without a year, 503 and 409, the limit per year,
    renewal in each case, the registration views, `recover-account` with every outcome and
    refusal, eligibility per year and the new error order);
  - the simulator: `create.test.ts` (the form's names and optional teams in the create request;
    the trustees' check refusing another name, other labels, another year or version 1; closing
    the previous elections in both modes), `next-year.test.ts`, `check-in.test.ts` (the token
    check, only `submitted` recorded, bounded memory and expiry, at-once approval after check-in
    and the 20-s fallback), `recovery.test.ts` (the code only in the answer, never in the status,
    log or sim-data), `register.test.ts` (renewal with the same passkey, 503 retry,
    `year_changed`), `status-v4.test.ts` (the frozen projections for every v5 job kind and state),
    and store tests (sim-data v1 to v2, the elections index);
  - end to end: `tools/e2e/test/year.e2e.test.ts` (the clock pinned in June 2026, one county
    started with `DEMO_YEAR_ENABLED` off through the harness's new `tierEnv` option): register,
    "already registered" and vote in 2026; cross-state duplicates within a year; Start next year
    refused while OPEN and for any year but the next; stale years (503, `registration_year_passed`,
    a state behind its county); a 2026 registration refused in a 2027 election, then renewal with
    the same passkey and a vote; renamed teams at every follower, in the browser-side check,
    `trustee:check` and the voting client; forged, tampered, replayed, lower, too-far and
    conflicting year records refused by every follower; one person's fingerprints differing in
    2026, 2027 and 2028; no election or team name in any tier log. And
    `tools/simulator/test/year.e2e.test.ts`: New election from a form with renamed teams and
    Team C, check-in approval at once and the fallback, recovery check-in, Start next year, renewal
    by Simulate registration, voting in a 2027 election, statuses v3, v4 and v5 parsing throughout,
    and no code, token or team name in the log. The hosted e2e passes the new routes through the
    front proxy;
  - the website (`web/test`): `vote-wizard.test.ts` (every transition: resume, the signed-in skip,
    renewed or code, already registered, year passed, held, every recovery outcome and error, a
    failed check-in as a note, the 503 retry, the step bar's marks, no code outside the passkey
    steps), `elections.test.ts` (the form from a draw, re-roll, every validation message, list rows,
    setup steps checked only from verified data), and updates to the routes (the ten redirects),
    voter (eligibility per year), simulator-client (v5) and register-flow tests.
- **Phase 5b (2026-12-04), the count, totals, cheating and flags:**
  - shared contracts (`packages/shared/test`): `count-schemas.test.ts` (every count schema and each
    broken rule; `decideCountyOutcome` for every combination of equal, differing, unreachable and
    not-closed observations and a digest differing in each field; `totalsFitStyle`;
    `resolveCountyResult`; `compareWithSimulated` with the remainder positive, zero and negative),
    `sim-v6-schemas.test.ts` (every v6 shape and the count and cheat request rules, with three
    frozen bd3c087 v5 documents in `test/fixtures/` that still parse), and the thirteen entry
    types in `schemas.test.ts`;
  - crypto: `election/count-basis.test.ts` (sign, verify, the hash and its tag, tag separation
    both ways, every `checkCountBasis` refusal in order with a minimal change, including
    `totals_unavailable` where federal held the agreed digest; the share targets;
    `verifyTrusteeShares` with a share moved by G; `decryptCountyResult` equal to the encrypted
    choices and zeros for an empty county; `verifyResultEntry`), the board's thirteen types and
    `verifyBoardEntry`, and `totalsJsonHash`;
  - migrations and grants: `privileges.test.ts` (the three count tables append-only for the app and
    owner roles, their CHECKs, the `count_basis` entry type), the migration lists, federal's
    action CHECK, and `adjustTotals` in `voting/totals.test.ts`;
  - the count at every tier (`packages/server-core/test/count/`, real test databases and stub
    peers): `store.test.ts` (round trips, a corrupted row refused), `recheck.test.ts` (every
    refusal: each `checkCountBasis` reason, `basis_misstates_self`, `_federal` and `_totals`, the
    logged `totals_unavailable` evidence, the postponement, peer evidence), `step.test.ts` (basis,
    shares per trustee, counted, disputed, withheld and empty counties, idempotence and a race with
    `runForElection`, the back-off), `routes.test.ts` (`/totals`, `/results`,
    `/reconcile/summary`, every limit and the tier-signed exemption), plus `snapshot.test.ts`;
  - federal: `count-start.test.ts` (every refusal in order; agreed, two of three with each odd
    role, every observation detail; federal odd fetching the totals from the county, then the
    state, else `totals_unavailable`; record 5 and the basis in one transaction; `snapshot_changed`;
    `followers_closing` within the grace and the odd tier after it; concurrent starts sign one
    record 5; the limits), `count-shares.test.ts` (every refusal in order, `invalid_share` with its
    audit row and nothing stored, re-upload 200, different 409, the last upload counting),
    `count-certify.test.ts` (every refusal; odd tiers and withheld counties not required; record
    6) and `count-view.test.ts`;
  - `tools/trustee/test/decrypt.test.ts`: a verifiable file, 0644, never overwritten, a missing
    `--out` created and no temp file left; a substituted key, a tampered basis, another record 5 and
    no record 5 refused; equivocation, dispute, an unconfirmed agreeing tier and a refusing odd tier;
    nothing to decrypt; usage errors;
  - the simulator: `count.test.ts` (CLOSED to CERTIFIED with the comparison, the lying trustee
    refused then the honest file, `lie_accepted`, resuming from TALLYING, `basis_refused` from an
    agreeing tier only, `basis_equivocation`, `count_unconfirmed`, certify retries, decrypt
    failures, `followers_closing` retried, a truncated shares file made again, the route checks
    and limits, v5 and v4 showing no job meanwhile), `cheat.test.ts` (each method against the right
    database, `cheat_too_late`, each code's fixed text and no foreign message, the route order, the
    10-cheat cap, the limits), `status-v5.test.ts` (every v6 job kind and state projected onto valid
    v5, v4 and v3; the bd3c087 documents round-trip), pruning that keeps a TALLYING election
    (`create.test.ts`), the cheats and count files (`store.test.ts`) and `partial_cast` voters
    (`vote.test.ts`);
  - the demo's insider (`tools/demo/test/cheat.test.ts`, real test databases): stuff writes N
    ballots, N roster keys and 2N signed board entries whose totals decrypt to the stuffed team
    and pass the chain and the sweep; toss deletes whole aliases with totals and counters matching
    what is left; edit rewrites rows the stored-ballot check then refuses, `tc` unchanged; it waits
    for federal's count-look lock (`busy`, nothing written); CLOSED allowed, TALLYING `too_late`;
    `not_simulator_election`, `unknown_tier`, `wrong_tier`; a bad owner URL fails without the URL
    in the message;
  - the count e2e (`tools/e2e/test/count.e2e.test.ts`, 11 scenarios on the six-tier fixture):
    voters cast known choices and every tier closes; start-count with every county agreed and the
    basis on every board after record 5; `trustee:decrypt` for every trustee; a lying trustee's
    `invalid_share` with its audit row; the honest uploads; a follower refusing a tampered share
    from a stub federal, then completing; every tier's results verified and equal to the choices
    cast, with the 5a shapes unchanged at TALLYING; certify refused while cedar is down, then record
    6 everywhere; a county withheld with its county and state down, and a misstating basis refused;
    a forged result at a follower refused by certify (`results_mismatch`); no title or team label in
    any tier log;
  - the cheat and count e2e (`tools/demo/test/cheat-count.e2e.test.ts`: the cluster, `demoCheats`
    and the simulator in process): New election, registration and voting; stuffing at pine flagged
    by aurora and federal with pine's roster grown; tossing at cedar, and stuffing harbor while
    borealis edits it (all three differ); Close voting and Count with a lying trustee (refused, two
    of three, withheld, certified); a second election where a state edits pine's ballots, the state
    is the odd tier and the result is honest; the frozen statuses parsing throughout and no title,
    team name or URL in any log. The hosted e2e runs status v6, cheat and count refusals with CORS,
    one cheat and the count routes through the front proxy;
  - the website (`web/test`): `flags.test.ts` (each flag at each tier, the two-of-three wording,
    "could not check", the grace and its alert confirmation, every evidence text), `count.test.ts`
    (the basis and each refusal, trustees, results per tier, the steps, the shares file with a
    secret share never accepted), `totals.test.ts` (resolution, popular vote, ties, withheld,
    Leading versus Winner, every map cell with text, the comparison never per team),
    `cheat.test.ts`, `checks.test.ts`, and additions to the simulator client (v6), elections (the
    Winner texts), map (`withFlags`), API, election status and styles tests (flag and winner
    contrast in both themes, no inline style, the Winner column at phone width).
- **The election wizard, one step at a time (2026-12-04), website only:** `election-wizard.test.ts`
  (every state's marks, details and reachability, a failed setup check, a version-1 election with
  no simulator entry and another year, cheats done versus skipped versus not known, the Register
  latch, `registeredForYear` counting the current year only, step-parameter resolution waiting
  until settled and never moving away from the step on screen, `defaultSettled` for each branch,
  the headings and tab titles, Back / Next labels and their reasons, the ready notes at CLOSED,
  TALLYING and CERTIFIED, the New election bar, and no inline style or HTML injection in the
  wizard pages); a routes assertion (`electionPagePath` with a step); and a styles test (the shown
  step is marked by a bar, not colour alone).
- **The enrollment passphrase (2026-12-04):**
  - crypto vectors (`packages/crypto/test/passphrase/passphrase.test.ts`,
    `test/ledger/keyed.test.ts`), computed with the installed noble: normalization, the KDF input,
    the seed and public key with the full and the minimum parameters, the proof payload (142
    bytes) and signature, the code binding, the challenge hash, the HKDF code-hash keys of two
    tiers and the v1 and v2 code hashes. Sync and async seeds agree; out-of-bounds parameters, a
    15-byte salt and an empty passphrase are refused before any Argon2 work; changing any payload
    field (county, challenge id, one challenge byte, the expiry by 1 ms, the code) fails
    verification, as do an untagged signature and every other `SIG_TAGS` tag; the identity point,
    a non-canonical encoding and a 31-byte key are invalid passphrase keys;
  - shared contracts (`packages/shared/test/passphrase.test.ts`, `passphrase-schemas.test.ts`):
    each rule at its boundary, the name forms, confirm, strength; 12- and 16-character codes (13–15
    refused); the KDF bounds; every new request schema with and without its optional field, and
    the old bodies still accepted;
  - the server (`packages/server-core/test/auth/passphrase.test.ts`, `code-hash.test.ts`, real test
    databases): the challenge route (no salt without a valid code; legacy answers `false` and
    writes nothing; the challenge stored only as its hash, 120 s, one open per code);
    `passphrase_required` writes nothing; the right proof enrolls; a replayed or cross-code proof
    is `passphrase_challenge_invalid` and leaves the other code's row untouched; a signature for
    one code on another's challenge is counted; 5 wrong proofs cancel the code with the hook called
    once, then `invalid_code`; `attempts` untouched by wrong proofs; 8 parallel wrong proofs count
    exactly the `passphrase_mismatch` answers and never more than 5; two parallel options with one
    valid proof make one WebAuthn challenge; a failing hook still commits the count and the
    cancellation; new codes are v2 and equal the identity's hash, a v1 row still enrolls until used
    or expired and is never matched for 16 characters, and a stolen copy of the code table can't be
    checked with the v1 hash or another tier's key; logs carry no code, challenge, salt, key or
    signature. Plus the identity's code-hash key (vectors; not a property), the 0010 CHECKs and
    `VS007` for the app and the owner (`auth-schema.test.ts`, `privileges.test.ts`), bootstrap with
    a hasher, and `admin:bootstrap` with a temporary keys folder refusing a key that doesn't match
    the config;
  - the county (`services/county/test/passphrase.test.ts`): apply with a key stores both rows, an
    invalid point is refused with nothing written, without a key it is legacy; approve, enrollment
    code, renewal, recover-account (the fresh application's key; a key-less fresh application gets
    a 12-character code) and the older recovery route (409 before revoking without the opt-in),
    each with and without the opt-in; a renewal held for review never decides the key; the
    cancellation event; the 0105 CHECKs (`schema.test.ts`);
  - end to end (`tools/e2e/test/passphrase.e2e.test.ts`, six tiers in process with the real
    `provePassphrase`): an intercepted code without the passphrase refused; the right passphrase
    enrolls and signs in; 5 wrong cancel, with the event, and a new code works; replayed and
    cross-code proofs refused; the salt never released without a valid code and in no other
    answer; a legacy registration enrolls with the 12-character code alone; a stolen code table
    can't be checked without the tier key; renewal without a passkey and "Lost your passkey?" with
    a new key (the old passphrase refused); no passphrase, seed, code, challenge, signature or salt
    in any tier log line. And `tools/e2e/test/old-site-contract.e2e.test.ts`: the 2024e92 request
    bodies, every answer's keys equal to the 2024e92 key sets, every code 12 characters, and the
    opt-in refusals for a registration with a key;
  - the simulator (`tools/simulator/test/enroll-proof.test.ts`, `long-codes.test.ts`, stub tiers):
    the registered key matches the saved seed, the proof verifies, a `false` challenge enrolls
    without a proof, staff enrollment makes no challenge call; my-code withholds a long code
    without the opt-in and drops a held code equal to `failedCode`; the 3-codes-a-day limit; the
    recovery check-in forwards the opt-in only when sent and maps `long_code_not_accepted`; the
    store round-trips the seed and loads an older v2 file; no seed, proof, code or salt in a log
    line or the status;
  - the website (`web/test/passphrase.test.ts`, `passphrase-source.test.ts`, and additions to the
    enroll, codes, vote-wizard, register-flow, api and sim tests): the tasks reproduce the vectors,
    an out-of-bounds county `kdf` is refused, legacy and required enrollment, a 404 treated as
    legacy, the stale code, the opt-in bodies, and a source scan that the passphrase modules and
    components use no browser storage, cookie or `console`, and create the worker only with
    `new URL(..., import.meta.url)`.
- **Still to come:** all attack scenarios produce their expected outcome in one
  `npm run scorecard`, which exits non-zero on any regression.
- **Manual:**
  - `npm run demo`, then the full button sequence on the 19-tier map;
  - the site walkthrough: Home, Vote, Register to vote with a Regular sample through to the
    passkey, the same sample again ("already registered", then sign-in), sign-in showing the open
    elections, and every Manage Election section. On 2026-12-02 the pages were checked in a real
    local demo with headless Edge screenshots, including at phone width (390 px, no sideways
    scroll), and the register flow was driven through the real API. The passkey steps need a real
    authenticator, so they are left to the manual pass;
  - the voting walkthrough (Phase 4b): on 2026-12-03 a local demo was driven in headless Edge with
    a virtual WebAuthn authenticator: Randomize, Register to vote, the voting passkey, an Audit
    then a Cast confirmed at all three tiers, the receipt and Check my vote with it, a re-vote,
    Simulate registration and Simulate voting with no reconciler alert, the turnout map, and Close
    voting, after which the ballot page says voting has closed. It was checked at 390 px (no
    sideways scroll) and 1280 px, in light and dark. Not driven in a browser: the "Finishing your
    earlier ballot" step (it needs a tier down mid-cast; the client and reducer tests cover it)
    and the keyboard focus order beyond the focused step heading;
  - the two wizards (Phase 5a): on 2026-12-03 a local demo was driven in headless Edge with a
    virtual WebAuthn authenticator. Covered: New election with renamed teams, Team C and 45/40/15
    (the form refused a case-insensitive duplicate and an invisible look-alike); the election page
    with every setup step checked from verified data; Simulate registration; Vote yourself as a new
    voter, from the sample identity and DMV check-in to the code, the passkey and a Cast confirmed
    at all three tiers, showing the renamed teams; the same identity again ("already
    registered"); Simulate voting, the turnout map and Close voting; Start next year (18 of 18
    followers); the same voter told to register for the new year, renewed with no new code and
    voting with the same passkey; "Lost your passkey?" with the authenticator cleared (no sample
    picker, a recovery code, a new passkey); the Behind the scenes links and an old-URL
    redirect. It was checked at 390 px (no sideways scroll) and 1280 px, in light and dark. The
    virtual authenticator has no account chooser, so the drive removed voting keys before each
    sign-in; a real device lists both passkeys;
  - the count walkthrough (Phase 5b): on 2026-12-04 a local demo was driven in headless Edge, at
    1280 and 390 px, in light and dark: a new election, Simulate registration and voting, a county
    stuffing ballots and its flag appearing on the map and in Cheating checks, Close voting, Count
    with a lying trustee (its upload refused, then the count certified), and Totals with the
    popular vote, the side-by-side results and the map coloured by winner;
  - the election wizard walkthrough (2026-12-04): a local demo driven in headless Edge with a
    virtual WebAuthn authenticator, using only the wizard's own buttons. New election showed the
    bar with Create in progress and the other seven pending, no links, and "Step 1 of 8: Create".
    Create opened the new election on Setup, which checked itself off; the ready note appeared and
    Next: Register voters became enabled while the page stayed on Setup (no auto-jump). Then
    Simulate registration at scale 0.05, Simulate voting (39 ballots, the turnout map, no flags);
    `?step=count` and `?step=bogus` on the OPEN election were replaced with `&step=vote`, and the
    list's link opened its default, Vote. Cheat read "Skip cheating" before any cheat; a county
    stuffing 10 ballots through the confirm dialog was flagged in Cheating checks on the Cheat step
    about 45 s later, and Next became "Next: Close voting". On Close voting, Next: Count was
    disabled with the record-4 reason until the confirmed close, then enabled with the note, the
    page staying put. Count with a lying trustee (one false share refused, the county counted two
    of three, certified) showed the certified note without moving; Results showed the winner, the
    state winners, the side-by-side table and the map. On the certified election the list opened
    Results, a click on Vote in the bar moved focus to its h2 and the tab title, the note was the
    certified one, Cheat was read-only with the cheats done, the browser's Back went back step by
    step, and `?step=create` became Results. Vote, Cheat, Count and Results were checked at 390 px
    in light and dark and at 1280 px in dark: the bar wraps and nothing scrolls sideways. It found
    the Simulate cheating panel's "checks above, count below" wording, fixed;
  - the enrollment passphrase walkthrough (2026-12-04): a local demo driven in headless Edge with a
    virtual WebAuthn authenticator. Simulate registration at scale 0.05 enrolled every simulated
    voter through the signed challenge, and Simulate voting succeeded. Voter 1 registered with a
    passphrase: `cat dog` was refused at the field (focus and `aria-invalid` on it, the details
    kept), a mismatched confirm was refused, and the key took about 0.6 s (about the same with a
    4× CPU throttle) with a progress bar. After the DMV check-in a 16-character code arrived
    ("expires in 13 days 23 hours") with the passphrase field and the mail note. An empty submit
    showed "Type your passphrase."; one wrong passphrase got the generic answer with the field
    cleared and the proof lines ending in the county's verify failed; the right one created the
    passkey, and the voter signed in and voted (confirmed across all 3 databases). Voter 2 took a
    16-character code to `/vote/enroll` (typed lower case with spaces): five wrong passphrases each
    got the same answer, a sixth try with the right one got `invalid_code` (cancelled) and created
    no passkey; back in the wizard a new code arrived, and the new code with the passphrase created
    the passkey. Voter 1's "Lost your passkey?" asked for a new passphrase; the 16-character
    recovery code refused the old passphrase and accepted the new one, and sign-in reached Choose
    an election. Checked at 1280 and 390 px, in light and dark, with no sideways scroll; the
    console showed only the favicon 404 and the expected 400s, no CSP error. It found and fixed the
    focus after an empty passphrase and the missing "use the new passphrase" hint on the recovery
    code. Not driven live: my-code's `failedCode` outside the queue window and the 3-codes-a-day
    limit (both covered by the simulator tests);
  - `npm run host` on the server, then the same sequence on the public site (runbook checks in
    `docs/OPS.local.md`);
  - real passkeys on a phone and a laptop, including QR cross-device sign-in;
  - the 3-line screen with one tier stopped (Retrying… until it's restarted).

## 20. Simulator and test controls

Added 2026-12-01. The simulator is a **service** (`tools/simulator`, `127.0.0.1:8700`) that
stands in for many separate people: thousands of voters, each county's registrar, the federal
election admin and the four trustees. It is what the test controls on the website talk to (since
Phase 5a the election wizard and Staff roles, §15).

Built in Phase 4a: setup, Randomize election, Simulate registration and Approve pending
registrations. It runs inside the `npm run demo` process (there is no separate command). Built in
the hosting phase (2026-12-02): a public mode that runs inside `npm run host` behind the front
proxy (§17), `POST /sim/my-code`, and the Become a registrar and Become election admin controls.
Built in the site restructure (2026-12-02): the **automatic simulated registrar** (below), which
replaced Approve pending registrations, and status format `vs-sim-status/v3`. Built in Phase 4b
(2026-12-03): **Simulate voting** and **Close voting** (below), and status format
`vs-sim-status/v4` at `/sim/status/v4`; `/sim/status` keeps serving v3. Built in Phase 5a
(2026-12-03): **New election** with the form's values (Randomize became New with a random draw),
Simulate voting and Close voting for a chosen election, the **DMV check-in** and the **recovery
check-in**, **Start next year**, Simulate registration renewing for the current year, and status
format `vs-sim-status/v5` at `/sim/status/v5`; v3 and v4 are frozen projections of it. Built in
Phase 5b (2026-12-04): **Count** and **Simulate cheating** (below), and status format
`vs-sim-status/v6` at `/sim/status/v6`; v5 became a frozen projection of it, as v4 did in 5a.
Since the election wizard went step by step (2026-12-04, §15), the v6 status feeds its step marks
for two things only: the registered-voter count (the demo's current year only; another year's is
not known) and the cheats list (not known when the status does not list the election). Every
other mark comes from what the browser verified.

**It has no back door.** After first-run setup it only uses the same public HTTP APIs real users
use, so every simulated registration and ballot passes the full checks, and the cheating checks are
tested for real. The simulator imports no database code at all, and a source test enforces that.
First-run setup uses the same one-time bootstrap codes a real office would (`admin:bootstrap`,
§6) to enroll the simulator's own software passkeys as the federal admin and as a registrar in
each county. The demo process creates those codes and hands them over through an in-memory
callback: they are never printed or written to disk. The Become a registrar and Become election
admin controls use a second callback of the same kind (below). **Simulate cheating** (Phase 5b) is
the one deliberate exception, and it is a door on purpose: it plays the dishonest insider the
checks exist for, through a third callback from the demo process that writes straight into a
tier's database (`demoCheats`, §17). The simulator still holds no database code; the source test
keeps enforcing that.

**Its state** (§9) lives in the gitignored `sim-data/` (`host-data/sim-data/` in the hosted demo),
folder 0700, files 0600, written atomically, never printed:
- `state.json`: the simulator's own passkeys and setup;
- `voters/<county>.json`: each simulated voter's passkey and, since Phase 5a
  (`vs-sim-voters/v2`), their registrations, one per year (year, application id, status token,
  status, reason; at most 20, ascending). A v1 file is read as one 2026 registration and written
  back as v2. Since 2026-12-04 each voter may also hold a `passphraseSeed` (a secret: below,
  "Simulated voters' passphrases"); the format stays `vs-sim-voters/v2`, and an older v2 file
  loads unchanged;
- `elections/<id>.json`: each simulator election's popularity, and since Phase 5a
  (`vs-sim-election/v2`) its name, year and teams. A v1 file reads as the template's name and
  labels and year 2026;
- `elections-index.json` (Phase 5a, `vs-sim-elections-index/v1`): every simulator election's id,
  creation time, name, year, teams and optional options, newest first, at most 100. It is rebuilt
  from the election files when missing, written at create, and **never pruned**;
- `grants.json` (2026-12-02): how many registrar and admin accounts visitors were given, per
  county and for federal (`vs-sim-grants/v1`, counts only). Missing means zero. A file that can't
  be read fails closed: no more grants until a reset;
- `issued-codes.json` (2026-12-02): which applications the simulated registrar gave an enrollment
  code, by application id and expiry only, never the code (`vs-sim-issued-codes/v1`, at most 2000
  entries). It is written once per pass that issued a code, even when that pass then fails;
- `votes/<electionId>/<county>.json` (Phase 4b, `vs-sim-votes/v1`, in a 0700 folder): the county's
  turnout, and for each selected voter their state (selected, key created, voted or failed), their
  voting passkey (secret key included), `seq`, tracking code and failure code. The ground-truth
  tally is kept as counts per option, plus `untallied`: voters found already voted whose choice
  this simulator never recorded, so that sum(tally) + untallied = voted. A choice itself is never
  stored. Public-mode pruning deletes an old election's votes folder with its popularity file.
  Since Phase 5b a simulated voter whose ballot two of the three tiers confirmed (the third
  refused or never answered) fails as `partial_cast` but is counted once in `untallied`, because
  the count will count it; so sum(tally) + untallied = voted + `partial_cast` voters. A later cast
  by that voter supersedes it and moves it into the tally;
- `cheats/<electionId>.json` (Phase 5b, `vs-sim-cheats/v1`): each Simulate cheating done on the
  election, at most 10: method, the tier written, the county, the team, N requested, how many were
  affected, the time and the visitor's 8-hex client tag (`local` in local mode). The client tag
  stays in the file; the status shows the rest;
- `counts/<electionId>.json` (Phase 5b, `vs-sim-count/v1`): the summary of the simulator's last
  Count job for the election: when it finished, the basis hash, whether it was certified, federal's
  refused uploads, and per county the simulator's ground truth as aggregates only
  (`{countyId, simulated, untallied}`: how many simulated voters' choices it recorded, and how many
  ballots it cast without recording the choice). Never the per-team split: next to the county's
  decrypted result it would reveal how the people on the site voted.

Check-ins (below) live in memory only, never in `sim-data/`. Log lines carry only ids, counts,
years and error codes; never an election or team name, which visitors type.

**Simulated voters' passphrases** (2026-12-04, a **simulation shortcut**). Simulated voters have
no passphrase and run no Argon2id. Each voter gets a random 32-byte `passphraseSeed`, kept in
`voters/<county>.json` with its other secrets (never logged, never in the status), and every
application it files sends that seed's Ed25519 public key as its `passphraseKey`, with a random
salt and `PASSPHRASE_KDF` as the claimed parameters. To enroll, it asks for the same challenge and
signs the same payload as the website (`signEnrollProof`), so the county can't tell the
difference; that is the point of the county accepting parameters it can't check (§6). A voter saved
before the change gets a seed at its next application; until then its registration is legacy.
Staff enrollment (setup, become-registrar, become-admin) makes no challenge call. A spent proof
challenge (`passphrase_challenge_invalid`) is retried once with a fresh one. One simulated
enrollment spends 2 hits of the county's enrollment-code budget (§6), which the local multiplier
covers. Approve, enrollment-code and the repair recovery send `acceptLongCodes: true`. The
status format is unchanged (`vs-sim-status/v6` and the frozen v5, v4 and v3), and so are the
register result counts.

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
`{ error, message? }`, and a 429 carries `retry-after`. The website's election wizard and Staff
roles appear whenever `/sim/status/v6` answers (§15; `/sim/status/v5` before Phase 5b).

| Route | Does |
|---|---|
| `GET /sim/status/v6` | `vs-sim-status/v6` (Phase 5b): everything in v5 below, plus the job in the v6 view (kinds adding `count` and `cheat`, with their results), each election's `cheats` (from its cheats file, oldest first, without the client tag) and `count` (its count summary, or null), `cheat: {available}` (whether a cheat callback is configured, so the page can say "Simulated cheating is off on this server"), and in public mode the v6 limits (the v5 ones plus `countPerClient`, `countGlobal`, `cheatPerClient`, `cheatGlobal`, `cheatsPerElection` and `cheatMaxBallots`) |
| `GET /sim/status/v5` | `vs-sim-status/v5` (Phase 5a), **frozen** at its bd3c087 shape since Phase 5b, a projection of v6 (`toStatusV5`): exactly the v5 keys in the v5 order; elections lose `cheats` and `count`; `cheat` is dropped; the limits keep only the v5 keys; a count or cheat job shows as no job. Its content as built in 5a: everything in v4 below except the single newest `election` and `voting`, plus `year` (`calendar`, `current`, whether federal reports `DEMO_YEAR_ENABLED`, and when the simulator last read and verified federal's `/demo-year`), `elections` (the simulator's elections from the index, newest 50, each with its name, year, creation time, teams and, when a votes file is cached, each county's target and how many voted), `voters` per county with `enrolled` (with a passkey) and `registered` (for the current year), the job in the v5 view (kinds `setup`, `create`, `register`, `vote`, `close`, `next_year`, plus the `electionId` it acts on once known), `checkInsWaiting` (a count) and the v5 limits. The popularity percentages are never shown |
| `GET /sim/status/v4` | `vs-sim-status/v4` (Phase 4b), **frozen** at its 0e245c0 shape for the site deployed then, and since Phase 5a a projection of v5 (since 5b of the projected v5): mode, ready flag, setup progress, simulated voters per county, the running or last job, `codesWaiting` (how many unexpired enrollment codes are held for people's own applications; never the codes), `autoApprove` (the simulated registrar: `enabled`, `state` off / waiting_for_setup / on, the last pass and the totals, counts only), `access` (whether grants work, registrar and admin grants so far, how many remain), `limits` (the limits in force in public mode, v4 keys only; null in local mode) and `voting` (for the newest simulator election, each county's target and how many voted, from the votes files; null when there are none). A create job shows as the old `randomize` kind and result, a register result loses its per-year fields, and a `next_year` job shows as no job |
| `GET /sim/status` | `vs-sim-status/v3`, unchanged for sites built before Phase 4b: the v4 status without `voting`, with only the v3 limits, and with `job: null` while the running or last job is a vote or close job. All four status routes share one limit |
| `POST /sim/elections` | Phase 5a: the New election form `{title, options: [{optionId, label, percent}]}` (the headline contest's options in template order, every required one, any optional one that runs) → starts a `create` job (202, v5 job view). 400 `bad_request` when the schema or the form's own checks refuse it (`electionFormIssues`, the same as the website's), and nothing is counted |
| `POST /sim/randomize` | starts a Randomize job (202): since Phase 5a a `create` job with a random draw of the form, answered as a v4 job view of kind `randomize` for older sites |
| `POST /sim/register` | `{}`, `{scale}` or `{perCounty}`: starts a Simulate registration job (202, v4 job view) |
| `POST /sim/vote` | `{}` or (Phase 5a) `{electionId}`: starts a Simulate voting job (202, v4 job view, Phase 4b). An id that isn't one of the simulator's elections is 400 `unknown_election` before any job starts |
| `POST /sim/close` | `{}` or (Phase 5a) `{electionId}`: starts a Close voting job (202, v4 job view, Phase 4b); 400 `unknown_election` as for vote |
| `POST /sim/next-year` | Phase 5a: `{year, confirm: true}` → starts a Start next year job (202, v5 job view) |
| `POST /sim/count` | Phase 5b: `{electionId, lyingTrustee}` (`lyingTrustee` a trustee id or null) → starts a Count job (202, v6 job view). In order, nothing counted on a refusal: 400 `bad_request`; 400 `unknown_election` (not one of the simulator's); 400 `bad_request` for a `lyingTrustee` that isn't a configured trustee; 409 `shares_unavailable` when any of the four trustees' share files is missing (public mode: "This election is too old to count on the shared demo: its trustees' key files were deleted to save space (the newest 5 simulator elections keep theirs)."; local mode: "The trustees' key files of this election are missing from the trustees folder."); the limits (429); 409 `job_running` |
| `POST /sim/cheat` | Phase 5b: `{electionId, method: stuff / toss / edit, countyId, optionId, count}` (`optionId` a team of the election for stuff and edit, null for toss; `count` 1–50) → starts a Simulate cheating job (202, v6 job view). In order, nothing counted on a refusal: 400 `bad_request`; 400 `unknown_election`; 400 `unknown_county`; 400 `unknown_option`; 503 `cheat_unavailable` without a cheat callback ("Simulated cheating runs only in npm run demo and npm run host"); 409 `cheat_limit` once the election has 10 cheats; the limits (429); 409 `job_running` |
| `POST /sim/check-in` | Phase 5a: `{countyId, applicationId, statusToken}`, the voting wizard's DMV check-in (200 `vs-sim-check-in/v1`, below) |
| `POST /sim/recovery-check-in` | Phase 5a: `{countyId, applicationId, statusToken}`, since 2026-12-04 with an optional `acceptLongCodes: true`, "Lost your passkey?" (200 `vs-sim-recovery/v1` with the code, below) |
| `POST /sim/my-code` | `{countyId, applicationId, statusToken}`, since 2026-12-04 with optional `acceptLongCodes: true` and `failedCode`: the applicant's own enrollment code, if one is held (200, below) |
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

Since 2026-12-04 (the enrollment passphrase, §6):
- a held **16-character** code (a registration with a passphrase key) is released only to a
  request with `acceptLongCodes: true`, which only the new site sends. Without it the answer keeps
  its old shape with `enrollmentCode: null`, no code request is recorded, and the log says
  `enrollment code withheld: page out of date`. 12-character codes are released either way;
- the new site also names the code it just saw fail (`failedCode`). A held code equal to it is
  dead (used, or cancelled after 5 wrong passphrases) and is dropped first, so the answer has no
  code and a new one is requested, even for an application outside the registrar queue window
  (log `held enrollment code dropped: it failed`).

The status token passes through and is never stored, logged or echoed. The log records only
`enrollment code released` or `enrollment code requested`, with the county. `issued-codes.json`
lets the simulated registrar replace, after a restart, exactly the codes it lost (the county still
reports them active), never a code a human registrar issued.

**The DMV check-in** (Phase 5a, `POST /sim/check-in`, the voting wizard's "DMV check-in
(simulated)" step). The simulator checks the status token with the county exactly as my-code does
(the same refusals: 404 `not_found`, 429 `rate_limited`, 503 `tier_unavailable`; 400
`unknown_county`). If the county says `submitted`, it remembers the check-in **in memory only**
(at most 2000, each for 30 minutes, the oldest dropped), brings the automatic registrar's next pass
forward, and answers `checkedIn: true`; any other status answers `checkedIn: false`. It is
idempotent. An application already used for a recovery is never checked in.

**The recovery check-in** (Phase 5a, `POST /sim/recovery-check-in`, "Lost your passkey?", §6). The
same token check, then: the application must still be `submitted` (409 `not_submitted`, "this
application was already decided; start again"), and the county's simulated registrar must be signed
in (503 `not_ready`). From then on the application is a **recovery vehicle**: never checked in,
never approved by the automatic registrar. The simulator, as that county's registrar, posts
`recover-account` on it once (10 s, one try). The county's 409 `no_registration`,
`held_for_review`, `registration_year_passed` and `invalid_status` pass through with the same status
and code (after `no_registration` or `held_for_review` the simulator also rejects the vehicle, best
effort); a 429 becomes 429 `rate_limited`; anything else 503 `tier_unavailable`. Since 2026-12-04
the request's `acceptLongCodes` is forwarded to `recover-account` only when the page sent it (the
deployed older site never does, and its recovery applications carry no key, so their codes stay
12 characters). The county's 409 `long_code_not_accepted` (a key but no opt-in) becomes 409
`long_code_not_accepted` with "This page is out of date: reload it and start the recovery again.",
and the vehicle is rejected (reason `other`). On success it answers 200 `vs-sim-recovery/v1` with
the outcome and the code. **The code is not held**: it goes
only into this answer, to the holder of that application's status token, and is never stored,
logged or shown in the status. The county records the recovery under the simulator's registrar
account only, so every check-in and recovery log line carries the visitor's keyed 8-hex **client
tag** (the one grant logs carry; `local` in local mode), never an address, id, token or code: that
tag is how a recovery is attributed to a client. The lines are `check-in recorded`, `recovery code
released` or `recovery: passkeys revoked, held`, and `recovery refused` or `recovery not run`, with
the county and the outcome or error code.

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
     Since Phase 5a only one that is **checked in**, or that was submitted at least 20 s ago
     (`SIM_AUTO_APPROVE.uncheckedApproveAfterMs`). That fallback is for sites that never check in
     (the one deployed before 5a), and it stays. A recovery vehicle is never approved.
     When the approval registers the applicant at once, the county returns the code with it, and
     the simulator holds it;
  3. drops every held code the county no longer reports as the active one, because a passkey was
     made, another code was issued, or it expired;
  4. issues a code for each code request of that county. An unexpired code that the county reports
     active is replaced only if it is the simulator's own (recorded in `issued-codes.json`, or its
     answer was lost), never a human registrar's. An application that is no longer in the queue
     snapshot (50 recent) is still asked for, and the county refuses with 409 if it is not
     registered or already has a passkey.

  Since 2026-12-04 approve and enrollment-code send `{acceptLongCodes: true}`, as the new site's
  registrar page does, so an application with a passphrase key gets its 16-character, 14-day code
  and one without gets the legacy 12-character code. Held codes may therefore live 14 days, still
  in memory only, at most 2000 (the oldest dropped). An application gets **at most 3 long codes a
  day** from here (memory only, so a restart forgets it; legacy codes don't count), because each
  new code allows 5 more passphrase guesses: after that no code is issued for the day (log
  `enrollment code not issued: daily limit for the application`), and the page points the voter to
  "Lost your passkey?".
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
| `GET /sim/status`, `/sim/status/v4`, `/sim/status/v5` and (Phase 5b) `/sim/status/v6` together, per client | 1200 per 10 minutes | every request |
| job starts (New election, Randomize, Simulate registration, Simulate voting, Close voting, Start next year, and since Phase 5b Count and Simulate cheating), per client | 10 per 10 minutes | only when a job starts |
| New election and Randomize together, per client | 4 per hour | only when it starts |
| New election and Randomize together, all clients | 12 per hour | only when it starts |
| Start next year, per client (Phase 5a) | 2 per hour | only when it starts |
| Start next year, all clients (Phase 5a) | 4 per hour | only when it starts |
| Simulate voting, per client | 4 per hour | only when it starts |
| Simulate voting, all clients | 12 per hour | only when it starts |
| Close voting, per client | 4 per hour | only when it starts |
| Close voting, all clients | 12 per hour | only when it starts |
| Count, per client (Phase 5b) | 4 per hour | only when it starts |
| Count, all clients (Phase 5b) | 12 per hour | only when it starts |
| Simulate cheating, per client (Phase 5b) | 4 per hour | only when it starts |
| Simulate cheating, all clients (Phase 5b) | 12 per hour | only when it starts |
| Simulate cheating, per election (both modes, Phase 5b) | 10, ever (the cheats file is never pruned, so the cap never resets until a demo reset) | when it starts |
| ballots per cheat (both modes, Phase 5b) | 1–50 | per request |
| grants (both kinds), per client | 5 per hour | only when granted |
| grants, all clients | 60 per hour | only when granted |
| grants ever, per data folder (both modes) | 500 | when granted |
| `POST /sim/my-code`, per client | 30 per 10 minutes | every attempt, a wrong token or bad body included |
| `POST /sim/check-in`, per client (Phase 5a) | 30 per 10 minutes | every attempt |
| `POST /sim/recovery-check-in`, per client (Phase 5a) | 10 per 10 minutes | every attempt |

A refused request gets 429 `rate_limited` with `retry-after`. `--visitor-rate-multiplier` (§17)
scales every per-client limit and none of the global ones, and `status.limits` shows the limits
in force. One job at a time is unchanged (409 `job_running`), and Simulate registration needs no
new cap: at most 130 simulated voters per county, ever.

**Jobs.** One job runs at a time, and a second request answers 409 `job_running`. Every job runs
the setup steps it still needs first, so pressing any button also retries a failed setup. The
exception is Simulate voting, which needs no simulator account (below); since Phase 5b also
Simulate cheating, which writes through the demo's callback, while Count signs in only as the
federal admin.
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
- **The simulator's year** (Phase 5a). It reads federal's `GET /demo-year` and verifies every
  record under the pinned federal key, as the browser does, never trusting federal's unsigned
  `currentYear`: at startup (one try; a failure is logged and the calendar year used), at the
  start of every job, and at the end of Start next year. Its current year is the calendar year
  in America/Chicago, or the newest verified record while federal reports `DEMO_YEAR_ENABLED` on.
  Status v5 shows it as `year`.

| Button | What the simulator does |
|---|---|
| New election (Phase 5a; before, Randomize election) | Starts from a form: from `POST /sim/elections` (the website's New election form), or for `POST /sim/randomize` a random draw of it (`drawElectionForm`): Team C runs with probability 1/3; Team A and Team B are each drawn from 44–52% and Team C from 1–6%, rounded to whole percents of at least 1 that sum to 100; the name is "<year> Presidential Election" and the teams keep the template's names. The form's percents are the headline contest's national popularity. Each county then gets a random lean of −15 to +15 points: Team A gains half and Team B loses half, then the county's shares are normalised again. Twelve steps: sign in as the federal admin; read and verify the demo year (§7); create (id `sim-YYYYMMDD-HHMMSS`, with the form's name, team names and optional teams; the job now knows the election's id); the key ceremony (all four trustee keys through the trustee CLI's keygen); upload the keys; finalize; the trustees' checks, now also the name, the team names and the year (§8.2); the follower cross-check; open; wait for all 18 followers; and "Closing the previous simulator elections", which since Phase 5a runs **in both modes** (before, public mode only): it closes every earlier simulator election that federal still reports OPEN, so one simulator election is open at a time. In public mode the same step also deletes the trustee folders (only `sim-` ids inside the trustees folder), popularity files and votes folders of those beyond the newest 5 that federal reports as neither OPEN nor (since Phase 5b) TALLYING, so a count never loses its trustee files mid-way; it never touches the elections index, nor (Phase 5b) the small cheats and count files. A pruned election can no longer be counted: Count answers 409 `shares_unavailable`. A failure there is logged and skipped, never fails the job. The popularity numbers stay in `sim-data/`; no tier ever sees them, and `/sim` doesn't show them either. A 409 `election_limit` from federal fails the job with `election_limit` ("the operator can reset the demo") |
| Simulate registration | Registers fake voters in every county through `/applications`, approves them as that county's registrar, and enrolls their software passkeys. The target per county is `clamp(round(population / 20 000), 20, 130)`, times an optional `scale` (0–10), or exactly `perCounty`; the six-tier fixture has no populations and defaults to 3. Pressing it again tops up to the target and resumes unfinished voters. Simulated voters live in real towns of their county with fictional streets. Since Phase 5a it registers for the simulator's current year `Y` (§5, read at the job's start): a voter with a passkey but no registration for `Y` **renews** (applies for `Y` with the same identity and is approved; the county links the existing account, so the same passkey signs in and no code is needed; counted as `renewed`); a voter without a passkey goes through the whole flow. A 503 `year_not_current` is retried until the job's timeout; a 409 `registration_year_passed` (the demo moved on during the run) fails the job with `year_changed` ("press again"). The repair rules below are scoped to `Y`. Since 2026-12-04 every application carries the voter's passphrase key and every enrollment signs the county's challenge with the voter's seed (above, "Simulated voters' passphrases") |
| Simulate voting | Built in Phase 4b (`tools/simulator/src/vote.ts`). It needs no simulator account: each voter signs in with their own login passkey. The target is the election named in the request (Phase 5a; it must be one of the simulator's), else the newest simulator election, and its federal records must verify against the pinned key and end in OPEN; otherwise the job fails with `no_open_election`. Since Phase 5a only voters registered for the election's year (`manifestYear` of the verified manifest) with a login passkey are eligible, since the county gives no one else an alias. Per county, the turnout is drawn once (55–85%) and kept in the votes file (§9), and the target is `round(eligible voters × turnout)`; a re-press selects more random voters until the target is met, so it tops up after new registrations. Every selected voter not yet voted, failed ones included, runs `@vs/voting-client`'s `runVote`, at most 8 at once: the same functions the ballot page calls, in the same order (load and verify, complete a ballot one tier lacks, the voting passkey, encrypt, sign, cast to all three tiers in parallel, check all three confirmations). A voting passkey lives in its own software authenticator, is saved before anything is cast, and is reused on a later press. Each choice is drawn from the county's popularity, so Team A usually wins but not always; it is never sent anywhere but encrypted, and only the tally counts are kept. A voter found already voted at all three tiers counts as voted, and as `untallied`. Each failure is recorded with its code (a tier's code, or `ballot_conflict` and `resend_failed` from the catch-up). The result lists per county the enrolled, turnout, target, voted and failed counts, plus `castThisRun` and `skipped`, every selected voter who had already voted. The job fails with `voting_failed` only when every voter it processed failed, and with `manifest_refused` at once if a ballot doesn't verify |
| Close voting | Built in Phase 4b (`tools/simulator/src/close.ts`). As the federal admin, it closes the same target election (the one named in the request since Phase 5a, else the newest OPEN simulator election) through the admin API (§7, sent once), then asks every state and county for `/election-status` until all follow or the follow timeout runs out. A follower counts as closed only when it reports CLOSED or later with a federal record that verifies against the pinned key. A timeout is not a failure: the result says how many of the followers closed. Each county deletes its alias links as it applies CLOSED (§10.1) |
| Start next year | Phase 5a (`tools/simulator/src/next-year.ts`), `POST /sim/next-year {year, confirm: true}`. As the federal admin: re-read and verify the demo year (federal's `DEMO_YEAR_ENABLED` off fails the job with `demo_year_disabled`; a year other than current + 1 with `demo_year_not_next`); close every election federal lists as OPEN, each detail verified first; ask federal once to sign the record (`POST /demo-year`, §7; federal's 409s fail the job with the same codes: `election_open`, `demo_year_not_next`, `demo_year_limit`, `demo_year_disabled`); then wait until every state and county reports the new year with that record verifying under the pinned key, at most the follow timeout (a timeout is not a failure: the result says how many followers reached it). Then it re-reads the year. Every earlier registration stops counting; the next Simulate registration renews the simulated voters. Logs carry years and counts only |
| Count (Phase 5b) | `tools/simulator/src/count.ts`, `POST /sim/count`, the election wizard's Count step. The simulator acts as the federal election admin and the four trustees and runs the whole count of a closed simulator election, checking each step as the browser does. Nine steps: (1) sign in as the federal admin; (2) read federal's election and verify its manifest and records against the pinned key (OPEN or earlier fails `not_closed`, "close voting first"); (3) at CLOSED, wait until every state and county reports CLOSED with a verified record, or the follow timeout (not a failure); (4) at CLOSED, Start the count (sent once; 409 `followers_closing` is retried every poll interval for up to 90 s; 409 `invalid_state` means someone else started it), then require a verified record 5; (5) verify the basis with `checkCountBasis` (`basis_refused` with its reason) and poll every state's and county's `/results` until every tier the basis counts on has accepted that basis hash ("N of M states and counties re-checked it"): a tier holding another basis fails `basis_equivocation`, an agreeing tier refusing it `basis_refused`, a timeout `count_unconfirmed`; a refusing odd tier is only a warning; (6) for each trustee, `trustee:decrypt`'s own code makes `<trustee>.shares.json` in the election's trustee folder (exit 2 is `basis_refused`, anything else `trustee_decrypt_failed`; its output lines are never logged); a file that is unreadable or for another basis, left by an earlier stop, is deleted and made again once. With a **lying trustee**, before that trustee's honest upload it uploads the same file with one random target's share moved by k·G (k 1–9, the proof unchanged): federal must refuse it with `invalid_share`, and accepting it fails the job with `lie_accepted`. Then each honest file is uploaded as the admin (409 `shares_exist` means it is already there); (7) wait until every tier has, for every county of its scope, a result that verifies under its pinned key and the basis hash, or the timeout (not a failure; "N of 19 tiers"); (8) at TALLYING, Certify, retrying 409 `results_missing` every poll interval until the follow timeout (then `results_missing` with federal's message), failing at once on `results_mismatch`, `basis_refused` or `shares_missing`, then require a verified record 6; (9) resolve every county from the verified results and compare with the simulator's own tally: counted = simulated choices + untallied + votes cast by people on the site (aggregates only), write `counts/<id>.json` and answer the result: each county's outcome and odd tier or reason, federal's refused uploads, results published N of M tiers, certified, and the comparison. Pressing it again resumes from wherever the election is (CLOSED, TALLYING or CERTIFIED). Logs carry ids, counts and codes only |
| Simulate cheating (Phase 5b) | `tools/simulator/src/cheat.ts`, `POST /sim/cheat`, the election wizard's Cheat (optional) step. Plays a dishonest insider by writing straight into one tier's database, the attack the checks exist for, through the demo's cheat callback (§17). Four steps: (1) federal's records verified against the pinned key; anything after CLOSED fails `cheat_too_late` ("the count has started; cheating is possible only before it"); (2) "Writing into <tier>'s database as a dishonest insider": the callback's codes become `cheat_failed` with a fixed text ("the count has started at that tier", "that database holds no ballots of this county to change", "the database was busy; try again", else "the database write failed"), never the callback's message; (3) record it in `cheats/<id>.json`; (4) the result: method, tier, county, team, requested and affected. The three methods: **stuff** (the county's database): N fake ballots for the chosen team under made-up aliases, each a valid encryption with valid proofs but a WebAuthn signature nobody made and a voting key nobody holds, with a `roster_entry` and a `ballot_cast` entry signed by the county, the roster, totals and counters updated as N first ballots, and nothing pushed to the state or federal; **toss** (the county's database): N random voters' aliases deleted with all their ballots, the append-only trigger disabled for that one transaction, and their active ballots subtracted from the totals (the board keeps their entries); **edit** (the county's **state** database): N of the county's active ballots rewritten into a fresh valid encryption for the chosen team under the same alias, the `tc` column and the stored `tc` and signature left alone, the trigger disabled for that transaction, and the state's totals adjusted. What catches each one is in THREAT_MODEL S01–S03 and §11.4: the reconcilers report extra, missing or `stored_ballot_invalid` and `totals_mismatch`, the flags show it, and the two-of-three basis ignores the odd database, so the result stays honest. Logs carry ids, counts and the client tag; never an election or team name |

Patrick, or anyone on the public site, can also register and vote in the voting wizard (Vote, or
Vote yourself on an election's page, §15) at any point while the election is open, alongside the
simulated voters.

**Error codes** of `/sim` added on 2026-12-02 (all `{ error, message? }`): `client_ip_required`
400, `unknown_county` 400, `cors_forbidden` 403, `not_found` 404 (my-code), `grant_limit` 409,
`rate_limited` 429, `grants_unavailable` 503 and `tier_unavailable` 503. Jobs can now also fail
with `election_limit`. Since Phase 4b Simulate voting and Close voting can fail with
`no_open_election`, and Simulate voting with `voting_failed`. Phase 5a added `bad_request` 400
(a New election form that doesn't fit), `unknown_election` 400 (vote or close naming an election
that isn't the simulator's), `not_submitted` 409 and `not_ready` 503 (recovery check-in), the
county's `no_registration`, `held_for_review`, `registration_year_passed` and `invalid_status` 409
passed through by the recovery check-in, and the job failures `year_changed` (Simulate
registration), `election_open`, `demo_year_not_next`, `demo_year_limit` and `demo_year_disabled`
(Start next year), and `manifest_refused` when the year changed during creation. Phase 5b added
the route codes `shares_unavailable` 409 (Count), `cheat_unavailable` 503, `cheat_limit` 409 and
`unknown_option` 400 (Simulate cheating), and the job failures `not_closed`, `basis_refused`,
`basis_equivocation`, `count_unconfirmed`, `trustee_decrypt_failed`, `lie_accepted`,
`results_missing`, `results_mismatch` and `shares_missing` (Count), and `cheat_too_late` and
`cheat_failed` (Simulate cheating). The enrollment passphrase (2026-12-04) added the county's
`long_code_not_accepted` 409, passed through by the recovery check-in.

In test mode one machine holds every trustee share and every simulated voter's keys (since
2026-12-04 their passphrase seeds too). That is a
demonstration of the mechanisms, not a real separation of power (THREAT_MODEL R-11). The hosted
demo is the same on its server, and there anyone can also hold a registrar or admin role
(THREAT_MODEL R-17 to R-19) and, since Phase 5b, press Simulate cheating (R-27).
