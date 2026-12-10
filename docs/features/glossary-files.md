# Glossary, one file per term

Each glossary term is its own file in `docs/glossary/`, so two PRs on different terms never conflict. `docs/architecture/glossary.md` is generated from those files, and a test fails when it is out of date. The `glossary/terms` lint takes its banned synonyms from each term's `banned:` list.

**How to use:** Add or edit `docs/glossary/<slug>.md` (`term:`, `section:`, optional `banned:` lines as `regex => word to use instead`, then the meaning). Run `node scripts/glossary.mjs` to rewrite the page; `node scripts/glossary.mjs --check` only checks it. Sections and the page intro live in `docs/glossary/_sections/` and `docs/glossary/_head.md`.
