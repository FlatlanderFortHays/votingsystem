# VotingSystem

A **simulated** online voting system for CSCI 625 (Security and Privacy). Simulated voters register
and vote. Every ballot is encrypted in the browser, signed with the voter's passkey, and recorded at
the **county, state and federal** databases at the same moment. The voter sees all three confirm,
and the three databases continuously cross-check each other.

The goal is to show, with a threat scorecard and a simulator of real attacks, where this design is
**more secure than mail-in voting** and where it is not. All identities are fake. It is not for real elections.

- [docs/DESIGN.md](docs/DESIGN.md): how it works (source of truth)
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): claims, scorecard, attack scenarios, residual risks
- [docs/SCHEMA.md](docs/SCHEMA.md): every database table, what it holds and what protects it
  (generated from the migrations; plain SQL in [db/schema/](db/schema/))
- [docs/REFERENCES.md](docs/REFERENCES.md): sources

## Try it online

**https://votingsystem-61a.pages.dev** runs the full demo. The home page shows the county map and
two choices:
- **Vote.** Register to vote with a sample identity. A simulated registrar approves it within
  seconds, and the page shows each check (county, state DMV and registry, federal duplicate check)
  as it happens. Your enrollment code then appears in your own tab (in a real election it would
  arrive by mail), and you create a passkey right there. Then sign in to see the open elections.
  Registering details that are already registered says "It looks like you are already
  registered" and takes you to sign-in.
- **Vote in an open election.** The ballot page shows its security checks as they happen. Your
  first visit creates a separate voting passkey for this election. Your choice is encrypted in the
  browser, and the tracking code appears before you pick Cast or Audit. Audit (signed with your
  voting passkey) reveals what the encrypted ballot really said, spoils it, and lets you encrypt
  again. Cast sends the same ballot to your county, state and federal at once, and three lines
  confirm it, each naming your choice. Then download your receipt (it never holds your choice),
  use **Check my vote** with the receipt or the tracking code, no sign-in needed, or change your
  vote: only your newest ballot counts. The home map shows each county's turnout.
- **Manage Election.** It has four sections:
  - Dev options: Randomize election, Simulate registration, Simulate voting, Close voting (after a
    confirmation), Become a registrar, Become election admin, and the limits;
  - the election admin console;
  - the county registrar console;
  - the status of every tier.

It is a **simulation, not a real election**. The Dev options are open to everyone and shared by
everyone: what you start, every other visitor sees. Anyone can press Randomize election,
Simulate registration, Simulate voting or Close voting, and anyone can become a county registrar or
the election admin, so anyone can read the applications. When an election closes, every voter at
each county is signed out, as part of forgetting which alias is whose; sign in again with your
passkey. **Never enter real personal data.** Use the generated sample identities on the register
form. Rate limits and caps, not a password, keep it usable; Dev options lists them under "Limits
on this shared demo".

Use this address only: other copies of the site (such as Pages per-deployment links) make no API
calls and show a link back here.

## Status (2026-12-03)

Phase 1 is built:
- the workspace and config;
- tier signing keys;
- database bootstrap SQL;
- the three tier services with signed, hash-chained public boards;
- the cross-tier reconciler;
- the ballot cryptography package (ElGamal on ristretto255 with zero-knowledge proofs).

Phase 2 is built:
- voter registration: county application, registrar approval, the state's simulated DMV and
  registry with in-state duplicate checks, and federal cross-state duplicate checks on keyed
  fingerprints;
- passkey sign-in for voters and registrars, enrollment codes, and passkey recovery;
- the website's register, enroll, sign-in and registrar pages;
- a software passkey authenticator for tests and simulated voters.

Phase 3 is built:
- the election lifecycle (draft, key ceremony, open, closed), run by an election admin at federal;
  every step is signed by federal, and every state and county verifies it before applying it;
- the federal-signed election manifest, checked against config by every tier and in the browser;
- the trustee key ceremony: a CLI that generates each trustee's key share (the secret never leaves
  the trustee's machine) and checks the finished manifest from the trustee's side;
- the website's `/admin` page and a public `/election` page showing every tier side by side.

Phase 4a is built (the 2026-12-01 redesign):
- 3 real states and 15 real counties around Dallas, so 19 tier databases. The tests keep a small
  fictional six-tier fixture;
- one contest with Team A, Team B and sometimes Team C, and four trustees: the federal office, a
  Team A observer, a Team B observer and an independent auditor;
- `npm run demo`: everything on a local PostgreSQL, with no setup;
- a local simulator behind the website's test controls: **Randomize election**, **Simulate
  registration** and **Approve pending registrations** (later replaced by the automatic simulated
  registrar). It uses only the public APIs;
- a county map on the home page and the `/election` page, and a "SIMULATION – not a real election"
  banner on every page.

The hosting phase is built (2026-12-02):
- the public site is the full demo: `npm run host` runs all 19 tiers, the simulator and a front
  proxy on one server behind one tunnel hostname;
- the test controls are open to every visitor, bounded by rate limits and caps, with **Become a
  registrar** and **Become election admin**;
- each applicant's enrollment code appears on their own Register page.

The site restructure is built (2026-12-02):
- two choices, **Vote** and **Manage Election**, with the map kept on the home page;
- a guided Register to vote flow: live progress of the real checks, then the code and the passkey
  in the same tab;
- an automatic simulated registrar that approves website applications within seconds (held
  registrations are left for a human registrar);
- after sign-in, the voter's page lists the open elections, verified in the browser.

Phase 4b is built (2026-12-03):
- voting: an anonymous alias and a separate voting passkey per election, stored at all three
  tiers; the ballot encrypted in the browser and sent to the county, state and federal at once,
  each checking it with the same code and answering with a signed confirmation;
- the ballot page with its security checks, the Benaloh audit (Cast or Audit after the tracking
  code), the three confirmation lines, a downloadable receipt, Check my vote and re-voting;
- sealed running totals that the three tiers compare without decrypting, and turnout on the map;
- when an election closes, each county deletes which alias belongs to which voter and signs its
  voters out;
- **Simulate voting** and **Close voting** in Dev options, running the website's own ballot code.

Next comes Phase 5: the count, the cheating flags and the scorecard.

## Running the demo

Requires Node 22.12 or newer.

```
npm install
npm run demo           # local PostgreSQL + all 19 tiers + the simulator + the website
```

Open http://localhost:5173. The home page shows the map; the test controls are under Manage
Election, Dev options. The first run
takes about 20 seconds to set up its database, and later runs reuse it. Ctrl+C stops everything
cleanly. `npm run demo -- --reset --yes` deletes the demo's local data (`demo-data/`, `sim-data/`,
`trustees/sim-*`) for a fresh start. All of it is gitignored, and none of it should sit in a
file-sync folder (DESIGN §17).

### Hosting it (operators)

```
npm run host           # all 19 tiers + the simulator in public mode + the front proxy on 127.0.0.1:8790
```

`npm run host` runs the public demo on one Linux server, as a non-root user, with its own
PostgreSQL and data in `host-data/` (gitignored). It never creates keys: copy `keys/` from the
machine whose public keys are pinned in `config/jurisdictions.json`. A tunnel points one hostname
at the front proxy, and the website's Pages build gets that origin from `VITE_VS_API_ORIGIN`
(production environment only). `npm run host -- --reset --yes` deletes `host-data/`. How it works
is in DESIGN §17; the step-by-step runbook is in `docs/OPS.local.md`, which is gitignored and not
in this repo.

## Other commands

```
npm test               # all tests; starts a throwaway local Postgres, no setup needed
npm run typecheck
npm run keys:generate  # creates tier signing keys and the states' fingerprint key in keys/ (gitignored)
npm run dev            # starts all 19 tier servers against a database host (needs .env, see .env.example)
npm run dev --workspace web                    # the website on localhost:5173, proxying to the tiers
npm run admin:bootstrap -- --tier dallas       # prints a one-time code for a county's first registrar
npm run admin:bootstrap -- --tier federal      # prints a one-time code for the first election admin
npm run trustee:keygen -- --election demo-2026 --all       # trustee key files in trustees/ (gitignored)
npm run trustee:check -- --share trustees/demo-2026/auditor.share.json --federal http://127.0.0.1:8600
npm run map:generate   # regenerates the website's county map from the Census shapes
npm run schema:generate  # regenerates db/schema/*.sql and docs/SCHEMA.md from the migrations
npm run build          # builds the website into web/dist
```

`trustee:check` exits 0 when the manifest is good and every tier holds it, 2 when the manifest is
refused, and 1 on a usage error or if a tier hasn't synced yet. The state and county tiers follow federal every
`ELECTION_SYNC_INTERVAL_MS` (default 5000), and `ELECTION_SYNC_ENABLED=false` turns that off.
