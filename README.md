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

**https://votingsystem-61a.pages.dev** runs the full demo. The top menu has two items, and the
home page shows them as two cards with a short "How it works":
- **Vote**, one guided page with a step bar:
  - **Register to vote for this year** with a sample identity, or say you're already registered.
    Registration lasts one calendar year: it expires every January 1st (US Central time), and
    registering again the next year renews your account, so your passkey keeps working. You also
    **choose a passphrase**. It never leaves your device: your browser turns it into a key
    (Argon2id) and sends the county only the key's public half.
  - **DMV check-in (simulated)** stands in for showing your ID at the county office. A simulated
    registrar then approves you at once, and the page shows each check (county, state DMV and
    registry, federal duplicate check) as it happens.
  - Then one of: "You are already registered for <year>"; "renewed, sign in with the passkey you
    already have"; or, the first time, your enrollment code appears in your own tab (in a real
    election it would arrive by mail, 16 characters, valid for 14 days) and you create a passkey
    right there, typing your passphrase again next to the code. The code alone is not enough:
    your browser uses the passphrase to sign a one-time challenge from the county, and the county
    checks the signature against the key it stored with your application. So someone who steals
    the letter from your mailbox can't create your passkey, and after 5 wrong passphrases the code
    is cancelled.
  - **Sign in** (with "Lost your passkey?": redo your details and the check-in with a **new**
    passphrase, and the simulated registrar gives you a recovery code that needs it; this is also
    how a forgotten passphrase is fixed), **choose an open election** you're registered for, and
    vote. The ballot shows its security checks as they happen. Your first visit creates a separate
    voting passkey for this election. Your choice is encrypted in the browser, and the tracking
    code appears before you pick Cast or Audit. Audit (signed with your voting passkey) reveals
    what the encrypted ballot really said, spoils it, and lets you encrypt again. Cast sends the
    same ballot to your county, state and federal at once, and three lines confirm it, each naming
    your choice. Then download your receipt (it never holds your choice), use **Check my vote**
    with the receipt or the tracking code, no sign-in needed, or change your vote: only your
    newest ballot counts.
- **Simulated elections**, where every election is run by the simulator:
  - the list of elections (name, year, teams, status, turnout and, once certified, the winner
    federal reports, checked in your browser) with the current **demo year** and
    **Start next year**, which moves the whole shared demo forward one year: open elections
    close, and everyone registers again for the new year;
  - **New election**: a pre-filled form you can edit (the election's name, the team names, an
    optional Team C and each team's share of the vote), with Re-roll. The names go into the
    election's federal-signed manifest; the percentages stay with the simulator;
  - each election is a **wizard you step through**, one step at a time, with a step bar whose
    marks come only from what your browser verified. **New election** is step 1, and each
    election's page opens on the step it has reached. You move on with Next (or a step in the
    bar); the wizard never moves by itself, and the browser's Back works:
    1. **Create**: the New election form above;
    2. **Setup**: checked off as your browser verifies it (the four trustees' keys and proofs, the
       signed manifest, every state and county following, voting open);
    3. **Register voters**: Simulate registration for the election's year;
    4. **Vote**: Simulate voting, **Vote yourself**, this election's turnout map and the
       **Cheating checks**: two flags per county, computed in your browser from public data, with
       a dashed outline on the map: "more votes than registered" and "the databases don't match"
       (naming the odd one out of the county's, the state's and federal's databases, with the
       reconcilers' findings in plain words);
    5. **Cheat (optional)**, while voting is open or closed, before the count: a county stuffs
       ballots, a county tosses ballots, or a state edits stored ballots, written straight into
       that database as a dishonest insider would, with the cheating checks right below. Only a
       demo reset undoes it. "Skip cheating" moves on for an honest election;
    6. **Close voting** (after a confirmation);
    7. **Count**: federal starts the count, the four trustees decrypt (optionally with one of them
       lying, which federal refuses), every database publishes its signed results, and federal
       certifies; each step is checked off in your browser;
    8. **Results**: the national popular vote and the winner, each state's winner, every county's
       county, state and federal results side by side, the map coloured by the winning team, and
       how the count compares with what the simulated voters chose;
  - **Behind the scenes**: the election status at every tier, the election admin console, the
    county registrar console, and Staff roles (become a registrar or the election admin).

It is a **simulation, not a real election**. The test controls are open to everyone and shared by
everyone: what you start, every other visitor sees. Anyone can create an election, simulate
registration or voting, simulate cheating, close voting, count or start next year, and anyone can
become a county registrar or the election admin, so anyone can read the applications. When an election closes, every voter
at each county is signed out, as part of forgetting which alias is whose; sign in again with your
passkey. **Never enter real personal data.** Use the generated sample identities on the register
form. Rate limits and caps, not a password, keep it usable; Staff roles lists them under "Limits
on this shared demo".

Use this address only: other copies of the site (such as Pages per-deployment links) make no API
calls and show a link back here.

## Status (2026-12-04)

Phases 1 to 5b and the enrollment passphrase are built (details below).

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

Phase 5a is built (2026-12-03):
- two wizards in the top menu: **Vote** (register, sign in and vote in one guided flow) and
  **Simulated elections** (the list, a New election form, a page per election); the staff pages
  moved to **Behind the scenes**;
- registration per year: it expires every January 1st, and re-registering renews the same account
  and passkey. The federal fingerprint includes the year, so federal can't link one person across
  years, while cross-state duplicates are still caught within a year;
- **Start next year**: a demo-wide year moved forward by a federal-signed record that every state
  and county verifies (enabled only in the demos);
- each election has its own name and team names, signed in the manifest with the election's year;
  voting needs a registration for that year;
- a simulated DMV check-in step and "Lost your passkey?" through the simulated registrar;
- the simulator status `vs-sim-status/v5` at `/sim/status/v5` (v3 and v4 stay for older sites).

Phase 5b is built (2026-12-04):
- **the count, two of three**: "Start the count" makes federal look again at every county's three
  databases (county, state, federal). Where all three match, the county is counted; where exactly
  two match, it is counted from those two and the third is named as the odd one; where no two
  match, it is withheld and the page says why. Federal signs this "count basis" with the agreed
  encrypted totals, and every state and county re-checks it for its own counties and refuses one
  that misstates what it holds. So a single cheating database is caught and ignored, and never
  changes the result;
- the trustees' decryption shares (`npm run trustee:decrypt`), uploaded by the election admin;
  federal and then every state and county check every share's proof, and a false share is refused
  and recorded;
- signed per-county results at all three tiers, certification once every database that agreed
  published exactly federal's numbers, and the totals computed in the browser;
- **Simulate cheating** (stuff, toss, edit) and a lying trustee, and the two cheating flags on the
  map;
- the simulator status `vs-sim-status/v6` at `/sim/status/v6` (v5, v4 and v3 stay for older
  sites).

After Phase 5b (2026-12-04), each simulated election became a step-by-step wizard: Create, Setup,
Register voters, Vote, Cheat (optional), Close voting, Count and Results, one step at a time. The
winner map uses US election colours: Team A blue, Team B red, Team C gold, ties purple.

The enrollment passphrase is built (2026-12-04). In a real election the enrollment code arrives by
mail, and until now whoever held the letter could create the voter's passkey and vote as them:
- the voter chooses a passphrase when registering. It never leaves the device: the browser
  derives a key from it (Argon2id) and the county stores only the public half;
- a mailed code (16 characters, 14 days) works only together with a signature by that key over a
  one-time challenge from the county; 5 wrong passphrases cancel the code, and the county records
  it;
- every tier stores codes under a keyed hash derived from its own signing key, so a stolen copy
  of a database can't be used to guess codes;
- it protects against **mail theft and leaked database copies**, not against a dishonest
  registrar or county insider, who can still issue codes directly. That stays detected, not
  prevented: every passkey change is on the public board, and Check my vote shows a replaced
  ballot (THREAT_MODEL S51–S54, R-31).

Next comes the scorecard against mail-in voting (with every attack scenario in one run) and the
"How it's secured" page.

## Running the demo

Requires Node 22.12 or newer.

```
npm install
npm run demo           # local PostgreSQL + all 19 tiers + the simulator + the website
```

Open http://localhost:5173. Vote is the voting wizard; Simulated elections has the test controls
(create an election there first). A full election story, step by step through the election
wizard (Next moves on once a step is possible):
1. **Create**: New election, then Create;
2. **Setup**: watch it check itself off as your browser verifies each record;
3. **Register voters**: Simulate registration;
4. **Vote**: Simulate voting; **Vote yourself** if you like (with a sample identity and a
   passphrase you choose);
5. **Cheat (optional)**: for example a county stuffing 20 ballots for one team; within about a
   minute **Cheating checks** flags that county, names it as the odd database and says what the
   state and federal found (or press Skip cheating);
6. **Close voting**;
7. **Count** (pick a lying trustee to see federal refuse a false share): the steps are checked
   off as the databases publish and federal certifies;
8. **Results**: the winner, the state winners, the three databases' results side by side (the
   cheating county's own result says "disputed") and the map coloured by winner.

The first run
takes about 20 seconds to set up its database, and later runs reuse it. Ctrl+C stops everything
cleanly. `npm run demo -- --reset --yes` deletes the demo's local data (`demo-data/`, `sim-data/`,
`trustees/sim-*`) for a fresh start, which also returns the demo to the calendar year. All of it
is gitignored, and none of it should sit in a file-sync folder (DESIGN §17).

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
npm run trustee:decrypt -- --share trustees/demo-2026/auditor.share.json --federal http://127.0.0.1:8600
                       # after Start the count: writes auditor.shares.json for the election admin to upload
npm run map:generate   # regenerates the website's county map from the Census shapes
npm run schema:generate  # regenerates db/schema/*.sql and docs/SCHEMA.md from the migrations
npm run build          # builds the website into web/dist
```

`trustee:check` exits 0 when the manifest is good and every tier holds it, 2 when the manifest is
refused, and 1 on a usage error or if a tier hasn't synced yet. `trustee:decrypt` runs the same
manifest check, then verifies federal's signed count basis and asks every state and county whether
they accepted it; it exits 0 once the shares file is written (it never overwrites one), 2 when it
refuses (a substituted key, a bad or equivocating basis, a basis a tier disputes), and 1 on a usage
or network error or while a tier hasn't re-checked the basis yet. Before writing it warns about
every county counted from two of three databases and every county with 2 or fewer ballots. The state and county tiers follow federal every
`ELECTION_SYNC_INTERVAL_MS` (default 5000), and `ELECTION_SYNC_ENABLED=false` turns that off.
`DEMO_YEAR_ENABLED` (default `false`) lets the tiers follow federal's signed "Start next year"
records; `npm run demo` and `npm run host` turn it on, and a real deployment never would.
