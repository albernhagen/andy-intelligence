# 2026-12-30: package.json holds a PR only when it changes what checks run (AI-1372)

- Andy (Dec 30): on Autopilot, a `package.json` change to the four dependency lists alone merges without him; anything else in the file waits. New registry packages may merge when checks are clean.
- A new package counts as checked only when this commit's security review names it as looked up (AI-1440: the security review checks every package a PR adds). Repos on older platform files keep holding new packages.
- Defaults Andy hasn't confirmed: git, tarball, file and alias values wait; a lockfile-only change keeps merging on Autopilot.
- Decision: ADR-0710. Risk: R-AI-1372.
