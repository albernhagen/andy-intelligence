# 2026-12-06: The merge queue re-runs a red main's failed checks once (AI-595)

- **What:** before holding for `main_red`, the queue re-runs main's failed required checks once per tip commit (ADR-0220). Red again: held as before. Green: merges go on and a `bug` ticket per check asks to make it deterministic.
- **Why:** main went red twice overnight on timing flakes and held every PR for hours. Andy, Dec 6: tests must be deterministic; a re-run is never a fix.
- **Found:** ADR-0154 counts running checks as not red, so a running re-run would let PRs merge onto the red tip; the round (`mainRerun`) blocks merges onto that tip until it settles. An Actions check run's id is its job's id, so the App's existing `actions: write` re-runs it.
