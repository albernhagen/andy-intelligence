---
page: docs/architecture/glossary.md
---

# andy-intelligence — Glossary

The only words for the system's concepts, one per concept (ADR-0058: Ticket model; ADR-0131: Milestones). UI, MCP tool descriptions, Claude prompts, docs, agent rules and tickets use these and nothing else. A `code name` differs only where the code is older; it stays in code, never in copy.

**Banned synonyms** (ESLint `glossary/terms`, AI-635, fails any user-facing string in `apps/*/src` and `packages/*/src`): each term's file in `docs/glossary/` lists its banned synonyms (`banned:`, as `regex => word to use instead`); the lint reads them there (AI-715, AI-728). Web copy also never cites a bare ADR or ticket number (`ADR-0217`, `AI-42`): say it in plain words or link the ticket (AI-693). A word joined to a path or id (`baseline-config`, `platform/baseline/`), a string that is one lowercase word (except as a JSX attribute value, plain or in braces, or a copy key's value like `title:`, AI-706), a compared value and a log line are code, not copy. Add a `banned:` entry to the term's file when a new synonym shows up.

**Editing:** this page is generated. One file per term in `docs/glossary/` (`<slug>.md`: `term:`, `section:`, optional `banned:`, then the meaning), sections in `docs/glossary/_sections/`, so two PRs on different terms never conflict (AI-728). After an edit run `node scripts/glossary.mjs`; `pnpm lint` fails when the page is out of date.
