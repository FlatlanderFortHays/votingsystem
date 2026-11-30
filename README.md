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

Status: design phase (2026-11-30). No code yet.
