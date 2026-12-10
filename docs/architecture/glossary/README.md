# andy-intelligence — Glossary

The only words for the system's concepts, one per concept (ADR-0058: Ticket model; ADR-0131: Milestones). UI, MCP tool descriptions, Claude prompts, docs, agent rules and tickets use these and nothing else. A `code name` differs only where the code is older; it stays in code, never in copy.

**One file per term** (AI-728), so parallel PRs never edit the same lines: each section is a folder here with a `README.md` (its `order`, title and intro), and each term is a file in it (`term`, `order`, its `banned:` synonyms, then its meaning). `pnpm glossary` prints the whole page and fails on a malformed file; the format is in `scripts/glossary.mjs`.

**Banned synonyms** (ESLint `glossary/terms`, AI-635, fails any user-facing string in `apps/*/src` and `packages/*/src`): each term file's `banned: <regex> => <word to use>` lines; `eslint.config.js` reads them from here. Web copy also never cites a bare ADR or ticket number (`ADR-0217`, `AI-42`): say it in plain words or link the ticket (AI-693). A word joined to a path or id (`baseline-config`, `platform/baseline/`), a string that is one lowercase word (except as a JSX attribute value, plain or in braces, or a copy key's value like `title:`, AI-706), a compared value and a log line are code, not copy. Add a `banned:` line to the term's file when a new synonym shows up.
