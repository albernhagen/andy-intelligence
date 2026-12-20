import type { Page } from "@playwright/test";
import type { SectionsView, SectionView } from "@andy/contracts";

/**
 * AI-739: the Product and Architecture pages. The fake API (e2e/fake-api.ts) has no GitHub, so
 * the sections read (AI-738) is served here: a brief, a long features folder that folds, an
 * empty section, and decisions as rows.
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
  ...s,
});

const missing = (id: SectionView["id"], title: string, path: string) =>
  section({ id, title, path, kind: "file", state: "missing" });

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
    entries: [
      "autopilot.md",
      "board-work-views.md",
      "daily-digest-email.md",
      "merge-queue.md",
      "needs-you-inbox.md",
      "new.md",
      "releases-page.md",
      "reviews-page.md",
      "ticket-panel.md",
      "weekly-reviews.md",
    ].map((name) => ({ name, path: `docs/features/${name}` })),
  }),
  section({
    id: "product.glossary",
    title: "Glossary",
    path: "docs/architecture/glossary/README.md",
    kind: "file",
    markdown: "Terms live one per file, grouped by area: planning, stages, merging.",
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
