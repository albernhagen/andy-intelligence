import type { Page } from "@playwright/test";
import type { FeatureDoc, SectionsView, SectionView } from "@andy/contracts";

/**
 * AI-739: the Product and Architecture pages. The fake API (e2e/fake-api.ts) has no GitHub, so
 * the sections read (AI-738) is served here: a brief, feature docs that fold and filter (AI-1010),
 * the glossary's terms, an empty section, and decisions as rows.
 */

const PROJECT = "ai";
const REPO = "albernhagen/andy-intelligence";

const section = (
  s: Pick<SectionView, "id" | "title" | "path"> & Partial<SectionView>,
): SectionView => ({
  kind: "heading",
  state: "present",
  markdown: null,
  entries: null,
  truncated: false,
  lastConfirmed: null,
  pending: null,
  pendingStale: false,
  ...s,
});

const missing = (id: SectionView["id"], title: string, path: string) =>
  section({ id, title, path, kind: "file", state: "missing" });

/** Ten feature docs, one not in the expected format (no title line), so the list folds. */
const FEATURES: FeatureDoc[] = [
  ["autopilot.md", "Autopilot", "Builds Ready tickets on its own.", "Settings, Autopilot."],
  ["board-work-views.md", "Board", "Stages, Ideas and List views of the work.", "Open Board."],
  [
    "daily-digest-email.md",
    "Daily digest email",
    "One email a day of what needs you.",
    "On by default.",
  ],
  ["merge-queue.md", "Merge queue", "Merges clean PRs one at a time.", "Open Merges."],
  [
    "needs-you-inbox.md",
    "Needs-you inbox",
    "Everything waiting on you, in one list.",
    "Open Inbox.",
  ],
  ["notes.md", null, "Loose notes without a title line.", ""],
  ["releases-page.md", "Releases page", "Each deploy and what it shipped.", "Insights, Releases."],
  ["reviews-page.md", "Reviews page", "Weekly reviews and their findings.", "Insights, Reviews."],
  ["ticket-panel.md", "Ticket panel", "A ticket's text, plan and runs.", "Press a ticket."],
  [
    "weekly-reviews.md",
    "Weekly reviews",
    "A weekly look at drift in the docs.",
    "Runs on its own.",
  ],
].map(([name, title, howItWorks, howToUse]) => ({
  path: `docs/features/${name}`,
  name: name as string,
  title: title ?? null,
  howItWorks: howItWorks as string,
  howToUse: howToUse as string,
  wellFormed: title !== null && howToUse !== "",
}));

const PRODUCT: SectionView[] = [
  section({
    id: "product.overview",
    title: "Overview and vision",
    path: "docs/product/brief.md#vision",
    markdown:
      "A personal control plane for agent-built software: Andy steers what each product is; agents plan, build, review and ship it under cost and quota controls.",
  }),
  section({
    id: "product.users",
    title: "Users",
    path: "docs/product/brief.md#users-and-business",
    markdown:
      "**Andy**, a staff engineer with about twenty side-project ideas. His limit is keyboard time, not ideas.",
    lastConfirmed: {
      at: "2026-12-08T21:40:00.000Z",
      by: { kind: "pull_request", number: 731, url: `https://github.com/${REPO}/pull/731` },
    },
  }),
  section({
    id: "product.goals",
    title: "Goals and non-goals",
    path: "docs/product/brief.md#goals-and-non-goals",
    markdown:
      "- Steer from one place; everything else runs on its own.\n- Several projects in parallel.\n- Readable on a phone.\n\n**Not:** teams and sharing.",
  }),
  section({
    id: "product.features",
    title: "Features",
    path: "docs/features/",
    kind: "folder",
    entries: FEATURES.map((f) => ({ name: f.name, path: f.path })),
    features: FEATURES,
    skipped: ["docs/features/new.md"],
  }),
  section({
    id: "product.glossary",
    title: "Glossary",
    path: "docs/architecture/glossary/",
    kind: "folder",
    entries: [{ name: "README.md", path: "docs/architecture/glossary/README.md" }],
    glossary: [
      {
        title: "Planning",
        intro: "",
        path: "docs/architecture/glossary/planning/",
        terms: [
          {
            term: "Ticket",
            meaning: "One unit of work: a feature, chore or bug.",
            path: "docs/architecture/glossary/planning/ticket.md",
          },
          {
            term: "Epic",
            meaning: "A group of tickets that ship one outcome.",
            path: "docs/architecture/glossary/planning/epic.md",
          },
        ],
      },
      {
        title: "Merging",
        intro: "",
        path: "docs/architecture/glossary/merging/",
        terms: [
          {
            term: "Merge queue",
            meaning: "Clean PRs merge one at a time, rebased on the latest `main`.",
            path: "docs/architecture/glossary/merging/merge-queue.md",
          },
        ],
      },
    ],
    skipped: [],
  }),
  missing("product.questions", "Open questions", "docs/product/questions.md"),
  missing("product.future", "Future ideas", "docs/product/future-ideas.md"),
];

const ARCHITECTURE: SectionView[] = [
  section({
    id: "architecture.overview",
    title: "Overview",
    path: "docs/architecture/ARCHITECTURE.md#3-system-overview-v1x",
    markdown:
      "A TypeScript monorepo. The web app and MCP server call one API; domain rules sit behind ports, so GCP and GitHub specifics stay in adapters.",
  }),
  section({
    id: "architecture.components",
    title: "Components",
    path: "docs/architecture/ARCHITECTURE.md#7-components",
    markdown:
      "| Component | Tech | Runs on |\n| --- | --- | --- |\n| Web app | React, Tailwind | Cloud Run |\n| API and MCP server | Node, Hono, Zod | Cloud Run |\n| Build sandbox | Claude Code | GitHub Actions |",
  }),
  missing("architecture.data", "Data", "docs/architecture/data.md"),
  section({
    id: "architecture.services",
    title: "Outside services",
    path: "docs/architecture/ARCHITECTURE.md#11-technology-choices",
    markdown: "- GitHub App: PRs, checks, rulesets.\n- Resend: Needs-you and digest email.",
  }),
  section({
    id: "architecture.decisions",
    title: "Decisions",
    path: "docs/architecture/adr/",
    kind: "folder",
    entries: [
      "0251-fix-deploy.md",
      "0253-unowned-prs.md",
      "0272-product-and-architecture-sections.md",
    ].map((name) => ({ name, path: `docs/architecture/adr/${name}` })),
  }),
  section({
    id: "architecture.constraints",
    title: "Constraints and quality bar",
    path: "docs/architecture/ARCHITECTURE.md#2-core-principles",
    markdown: "Public repo: no secrets. Every PR green before merge.",
    lastConfirmed: {
      at: "2026-12-09T15:00:00.000Z",
      by: { kind: "review", reviewId: "w-2026-12-07" },
    },
  }),
  missing("architecture.questions", "Open questions", "docs/architecture/questions.md"),
];

const view = (page: "product" | "architecture", sections: SectionView[]): SectionsView => ({
  readable: true,
  page,
  repo: REPO,
  defaultBranch: "main",
  layout: "repo",
  mapProblem: null,
  sections,
  pullRequest: null,
  firstFill: null,
  draftable: 0,
});

export async function mockDocPages(page: Page) {
  await page.route(`**/api/projects/${PROJECT}/sections/product`, (route) =>
    route.fulfill({ json: view("product", PRODUCT) }),
  );
  await page.route(`**/api/projects/${PROJECT}/sections/architecture`, (route) =>
    route.fulfill({ json: view("architecture", ARCHITECTURE) }),
  );
}
