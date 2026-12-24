// The shared strict preset (eslint.preset.js, AI-497) plus this repo's layers and globals.
import { strictPreset } from "./eslint.preset.js";
import { glossaryBans } from "./scripts/glossary.mjs";

const OWN = (...names) => names.map((n) => `@andy/${n}`);

// AI-635: one domain language. AI-728: each term's banned synonyms live in its own file under
// docs/architecture/glossary/ (`banned:` lines), so parallel renames never conflict here.
const TERMS = glossaryBans(import.meta.dirname);

// AI-598: motion started from script goes through apps/web/src/lib/motion.ts.
const MOTION = [
  {
    selector: "Property[key.name='behavior'][value.value='smooth']",
    message: "Use scrollIntoViewGently from @/lib/motion: it honours reduced motion (AI-598).",
  },
  {
    selector: "CallExpression[callee.property.name='animate'][arguments.length>=2]",
    message: "Use animateGently from @/lib/motion: it honours reduced motion (AI-598).",
  },
];
const USE_ACTION_BUTTON =
  "Use ActionButton from @/components/ui/action-button: it shows pending, done and the error where Andy clicked (AI-447, AI-1128). An exception needs an eslint-disable comment with the reason.";
// AI-1128: in screens and components, every write starts from ActionButton, whether a click
// starts it inline, through a named handler, a form's submit or a callback prop.
const ANY_WRITE = "CallExpression[callee.property.name=/^mutate(Async)?$/]";
// Controls that save on change, drag reorder and the OAuth callback are not buttons (AI-1128's
// out of scope): there only an inline onClick write is refused.
const SAVE_ON_CHANGE = [
  "pages/ProjectSettingsPage.tsx",
  "pages/EmailSettingsPage.tsx",
  "pages/GitHubPage.tsx",
  "pages/RoadmapPage.tsx",
  "pages/BoardPage.tsx",
  "components/ToleranceSetting.tsx",
  "components/WorkerControls.tsx",
  "components/MilestoneControls.tsx",
  "components/DispatchControls.tsx",
  "components/AutonomySetting.tsx",
  "components/EmailControls.tsx",
  "components/roadmap/**",
].map((p) => `apps/web/src/${p}`);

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
        forbid: OWN("domain", "store", "github", "api", "web"),
        message: "contracts is the bottom layer: no other @andy package.",
      },
      {
        files: ["packages/domain/**", "packages/store/**", "packages/github/**"],
        forbid: OWN("domain", "store", "github", "api", "web"),
        message: "domain and the adapters depend on @andy/contracts only (ports, ADR-0032).",
      },
      {
        files: ["apps/api/**"],
        forbid: OWN("web"),
        message: "apps don't import each other.",
      },
      {
        files: ["apps/web/src/**"],
        ignores: ["apps/web/src/test/**"],
        forbid: OWN("store", "github", "api"),
        message: "web talks to the API over HTTP; only its test harness may build the app.",
      },
    ],
    // AI-635: one domain language (docs/architecture/glossary/). UI, API, MCP and agent copy
    // never uses these synonyms; code names (identifiers, comments) may.
    glossary: {
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.ts"],
      terms: TERMS,
    },
    // AI-822: complexity 15, 100 code lines, 5 parameters per non-test function.
    functionLimits: true,
    // AI-824: every Firestore collection or query read is capped (ADR-0191).
    boundedReads: { files: ["packages/store/src/**/*.ts"] },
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
        ...MOTION,
        // AI-447: a click that starts a write always shows pending, done and the API's error.
        { selector: `JSXAttribute[name.name='onClick'] ${ANY_WRITE}`, message: USE_ACTION_BUTTON },
      ],
    },
  },
  {
    // AI-1128: the same, for writes started anywhere in a screen or component. This block
    // replaces the one above for these files (a later rule's options win), so it repeats MOTION.
    files: ["apps/web/src/components/**/*.tsx", "apps/web/src/pages/**/*.tsx"],
    ignores: [
      "apps/web/src/**/*.test.tsx",
      "apps/web/src/components/ui/action-button.tsx",
      ...SAVE_ON_CHANGE,
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...MOTION,
        { selector: ANY_WRITE, message: USE_ACTION_BUTTON },
      ],
    },
  },
  {
    // AI-1083 (ADR-0300): a user's request never waits on the build queue. Wire a service with
    // dispatchSoon (packages/domain/src/dispatch-soon.ts), which queues the tick. The watchdog
    // queue's own callbacks (watchdog.ts) are background work already and may run it.
    files: ["apps/api/src/**/*.ts"],
    ignores: ["apps/api/src/**/*.test.ts", "apps/api/src/watchdog.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          "AwaitExpression > CallExpression[callee.name='dispatchNext']",
          "AwaitExpression > CallExpression[callee.property.name='dispatchNext']",
          "AwaitExpression > CallExpression > MemberExpression.callee > CallExpression.object[callee.name='dispatchNext']",
          "AwaitExpression > CallExpression > MemberExpression.callee > CallExpression.object[callee.property.name='dispatchNext']",
          "NewExpression > Identifier.arguments[name='dispatchNext']",
        ].map((selector) => ({
          selector,
          message:
            "Don't make a request wait on the build queue: use dispatchSoon, which queues the tick (AI-1083, ADR-0300).",
        })),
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
