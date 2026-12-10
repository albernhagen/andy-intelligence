// The shared strict preset (eslint.preset.js, AI-497) plus this repo's layers and globals.
import { strictPreset } from "./eslint.preset.js";

const OWN = (...names) => names.map((n) => `@andy/${n}`);

// AI-635: one domain language (docs/architecture/glossary.md); see `glossary` below.
const TERMS = [
  { banned: "user stor(y|ies)|stor(y|ies)", use: "ticket" },
  { banned: "slices?", use: "ticket" },
  { banned: "sub-?tasks?", use: "child ticket" },
  { banned: "work items?", use: "ticket" },
  { banned: "sprints?", use: "milestone" },
  { banned: "baselines?", use: "platform files" },
  { banned: "drift(s|ed|ing)?", use: "out-of-date platform files" },
  { banned: "managed files?", use: "platform-owned file" },
  { banned: "seed(ed)? files?", use: "starter file" },
  { banned: "kept (paths?|kinds?)", use: "owner-merge files" },
  { banned: "all[- ]clean", use: "Merge when green" },
  { banned: "gates?|gated|gating", use: "merge check" },
  { banned: "sync(s|ed|ing)?", use: "update from main" },
  { banned: "DoR|definition of ready", use: "Ready checklist" },
  { banned: "dispatch(es|ed|er|ing)?", use: "auto-build" },
  { banned: "executors?", use: "Runs on" },
  { banned: "(?<!local )runners?", use: "your computer (local runner)" },
  { banned: "harness(es)?", use: "agent tool" },
  { banned: "verify (tasks?|steps?|reports?|routes?|runs?)", use: "post-deploy check" },
  { banned: "model scouts?|scout(s|ed|ing)?", use: "model check" },
  { banned: "ideat(e|es|ed|ing|ion)", use: "shape an idea" },
  { banned: "catch[- ]ups?", use: "manual update" },
];

export default [
  ...strictPreset({
    rootDir: import.meta.dirname,
    // template/ is linted in the repos it is copied into (its own tsconfig would confuse this one).
    // `.env*`: the build sandbox leaves empty read-only placeholders such as `.env.test.local`.
    ignores: ["**/*.gen.ts", "infra/**", "template/**", "**/.env*"],
    untyped: ["vitest.*.ts", "**/vitest.config.ts", "**/*.d.mts", "platform/evals/inputs/**"],
    // Layers (domain-and-ports.md): contracts at the bottom; domain and the adapters see only
    // contracts; apps sit on top and never import each other (web's test harness may build the API).
    layers: [
      {
        files: ["packages/contracts/**"],
        forbid: OWN("domain", "store", "github", "api", "web", "local-runner"),
        message: "contracts is the bottom layer: no other @andy package.",
      },
      {
        files: ["packages/domain/**", "packages/store/**", "packages/github/**"],
        forbid: OWN("domain", "store", "github", "api", "web", "local-runner"),
        message: "domain and the adapters depend on @andy/contracts only (ports, ADR-0032).",
      },
      {
        files: ["apps/local-runner/**"],
        forbid: OWN("domain", "store", "github", "api", "web"),
        message: "local-runner depends on @andy/contracts only.",
      },
      {
        files: ["apps/api/**"],
        forbid: OWN("web", "local-runner"),
        message: "apps don't import each other.",
      },
      {
        files: ["apps/web/src/**"],
        ignores: ["apps/web/src/test/**"],
        forbid: OWN("store", "github", "api", "local-runner"),
        message: "web talks to the API over HTTP; only its test harness may build the app.",
      },
    ],
    // AI-635: one domain language (docs/architecture/glossary.md). UI, API, MCP and agent copy
    // never uses these synonyms; code names (identifiers, comments) may.
    glossary: {
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.ts"],
      terms: TERMS,
    },
  }),
  {
    // AI-693: web copy never cites a bare ADR or ticket number; link a ticket key instead.
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.*", "**/test/**"],
    rules: {
      "glossary/terms": [
        "error",
        {
          terms: [
            ...TERMS,
            { banned: "(ADR|AI)-\\d+", use: "plain words, or a link to the ticket" },
          ],
        },
      ],
    },
  },
  {
    // AI-594: screenshots never gate (AI-464, ADR-0176), so specs take them through
    // e2e/screen-expect.ts, which lets a screen that won't hold still pass with a warning.
    files: ["apps/web/e2e/**/*.ts"],
    ignores: ["apps/web/e2e/screen-expect.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='toHaveScreenshot']",
          message: "Use toShowScreen from ./screen-expect: a screenshot must never fail a check.",
        },
      ],
    },
  },
  {
    // AI-599: every page a spec opens gets the seed's clock and refuses writes no route serves.
    files: ["apps/web/e2e/**/*.spec.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              importNames: ["test"],
              message: "Import test from ./test: fixed clock, no writes to the shared fake API.",
            },
          ],
        },
      ],
    },
  },
  {
    // Motion started from script ignores reduced motion; screens were captured mid-scroll
    // (AI-594). Go through apps/web/src/lib/motion.ts, which honours it (AI-598).
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Property[key.name='behavior'][value.value='smooth']",
          message:
            "Use scrollIntoViewGently from @/lib/motion: it honours reduced motion (AI-598).",
        },
        {
          selector: "CallExpression[callee.property.name='animate'][arguments.length>=2]",
          message: "Use animateGently from @/lib/motion: it honours reduced motion (AI-598).",
        },
      ],
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { process: "readonly" } },
  },
  {
    files: ["platform/**/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly", Buffer: "readonly" } },
  },
];
