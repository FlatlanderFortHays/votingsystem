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

## Status (2026-12-01)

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
  registration** and **Approve pending registrations**. It uses only the public APIs;
- a county map on the home page and the `/election` page, and a "SIMULATION – not a real election"
  banner on every page.

Voting comes next (Phase 4b), then the count, the cheating flags and the scorecard (Phase 5).

## Running the demo

Requires Node 22.12 or newer.

```
npm install
npm run demo           # local PostgreSQL + all 19 tiers + the simulator + the website
```

Open http://localhost:5173. The home page shows the map and the test controls. The first run
takes about 20 seconds to set up its database, and later runs reuse it. Ctrl+C stops everything
cleanly. `npm run demo -- --reset --yes` deletes the demo's local data (`demo-data/`, `sim-data/`,
`trustees/sim-*`) for a fresh start. All of it is gitignored, and none of it should sit in a
file-sync folder (DESIGN §17).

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
