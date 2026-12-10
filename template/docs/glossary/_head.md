---
page: docs/glossary.md
---

# Glossary

One term per domain concept. UI, API, docs and agent rules use these and nothing else.

This page is generated from `docs/glossary/`: one file per term (`<slug>.md` with `term:`, `section:`, optional `banned:`, then the meaning; a name the code uses goes in the meaning), sections in `docs/glossary/_sections/`. After an edit run `node scripts/glossary.mjs`; `pnpm lint` fails when the page is out of date. A synonym that shows up in code goes in its term's `banned:` list as `regex => word to use instead`; pass `bannedTerms()` from `scripts/glossary.mjs` to `eslint.config.js`'s `glossary` option so lint rejects it in user-facing strings.
