export function App() {
  return (
    <main className="page">
      <h1>VotingSystem</h1>
      <p>
        VotingSystem is a simulated online voting system for a CSCI 625 Security and Privacy class
        project, not for real elections. Ballots are encrypted in the browser, recorded by county,
        state and federal servers at the same time, and cross-checked so that tampering is detected.
      </p>
      <p className="status">Status: under construction</p>
      <p>
        <a href="https://github.com/FlatlanderFortHays/votingsystem">Source code on GitHub</a>
      </p>
    </main>
  );
}
