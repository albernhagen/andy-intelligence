# Glossary

One term per domain concept. UI, API, docs and agent rules use these and nothing else.

**One file per term**, so parallel PRs never edit the same lines. Each section is a folder here with a `README.md` (frontmatter `order` and an optional `column`, the first column's heading, default Term; then `# <section title>` and any intro); each term is a file in it:

```markdown
---
term: Ticket
order: 1
banned: stor(y|ies) => ticket
---

One unit of work: one PR.
```

`order` sorts terms in their section (then by name). Each `banned: <regex> => <word to use>` line is a synonym that `eslint.config.js` passes to the `glossary` option, so lint rejects it in user-facing strings. `node scripts/glossary.mjs` prints the whole glossary and fails on a malformed file. A repo that started before this layout adopts it through its manual update ticket "Keep one glossary file per term".
