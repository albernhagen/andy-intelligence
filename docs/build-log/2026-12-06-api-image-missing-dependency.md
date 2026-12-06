# 2026-12-06: Control plane deploys crashed on a missing dependency (AI-571)

- **What broke:** every Deploy control plane run after PR #606 (AI-565: Control plane holds the Claude token) failed: the new revision never listened on 8080, so prod stayed on the last good revision.
- **Why:** `packages/github/src/seal.ts` imports `libsodium-wrappers`. `apps/api/build.mjs` bundles `@andy/*` and leaves npm packages external; the image installs them with `pnpm --filter @andy/api deploy --prod`, which installs only `@andy/api`'s own dependencies. `node dist/main.js` died with `ERR_MODULE_NOT_FOUND`. Tests and CI build passed, because the workspace has the package.
- **Fix:** `@andy/api` declares `libsodium-wrappers`; the build's externals plugin (`apps/api/externals.mjs`) fails on any bare import `@andy/api` doesn't declare.
- **Found while:** looking into MCP `merge_pr` answering "internal error" from about 02:20 UTC.
