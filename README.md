# VotingSystem

A **simulated** online voting system for CSCI 625 (Security and Privacy). Simulated voters register
and vote. Every ballot is encrypted in the browser, signed with the voter's passkey, and recorded at
the **county, state and federal** databases at the same moment. The voter sees all three confirm,
and the three databases continuously cross-check each other.

The goal is to show, with a threat scorecard and a simulator of real attacks, where this design is
**more secure than mail-in voting** and where it is not. All identities are fake. It is not for real elections.

- [docs/DESIGN.md](docs/DESIGN.md): how it works (source of truth)
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): claims, scorecard, attack scenarios, residual risks
- [docs/REFERENCES.md](docs/REFERENCES.md): sources

## Status (2026-11-30)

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

The election lifecycle, voting and the tally come next.

## Running it

Requires Node 22.12 or newer.

```
npm install
npm test               # all tests; starts a throwaway local Postgres, no setup needed
npm run typecheck
npm run keys:generate  # creates tier signing keys and the states' fingerprint key in keys/ (gitignored)
npm run dev            # starts all six tier servers (needs a database and .env, see .env.example)
npm run dev --workspace web                    # the website on localhost:5173, proxying to the tiers
npm run admin:bootstrap -- --tier pine         # prints a one-time code for a county's first registrar
npm run build          # builds the website into web/dist
```
