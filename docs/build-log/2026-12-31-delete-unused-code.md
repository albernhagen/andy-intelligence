# 2026-12-31: Delete code that nothing uses (AI-1509)

- Non-test lines (`git ls-files '*.ts' '*.tsx' '*.mjs'`, without `.test.`/`.spec.` files and `e2e/` folders): 239,516 before, 238,653 after.
- Removed: the membership store, port and fake (AI-251); the hand-run release-note backfill and epic stage fix-up scripts, their runbooks and the code only they used; the web components `Field` and `Linkify`. M8: Project members rebuilds member storage when it starts (design: ADR-0127).
- Kept: `apps/web/src/components/ui/tabs.tsx`, which only its test uses. It is the only user of the package `@radix-ui/react-tabs`, a build task can't change `package.json`, and `pnpm lint` fails on an unused package.
- Kept: the Needs-you causes `plan_review` and `plan_rejected`. Nothing writes them, but stored tickets may still carry them.
