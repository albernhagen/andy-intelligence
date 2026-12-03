import type { Page } from "@playwright/test";
import type { BriefAnswers } from "@andy/contracts";
import { renderBrief } from "@andy/domain";

/**
 * AI-484: the Brief page. The fake API (e2e/fake-api.ts) has no GitHub, so the brief on the
 * default branch is served here; an edit is answered with an opened PR and the page re-reads the
 * brief with that PR open.
 */

const PROJECT = "ai";
export const BRIEF_ANSWERS: BriefAnswers = {
  projectName: "Andy Intelligence",
  idea: "A personal control plane that turns tickets into merged PRs with agents.",
  problem: "Agent work is scattered across chats, branches and CI runs with no single view.",
  users: "Andy, from the web first and Claude second.",
  business: "No revenue intent.",
  vision: "Andy approves milestones; agents refine, build and merge them overnight within caps.",
  goals: ["One board for every project", "Agents build to green PRs", "Spend stays capped"],
  nonGoals: ["Teams and sharing"],
  stack: "TypeScript monorepo, React, Hono.",
  cloud: "GCP Cloud Run and Firestore, scale to zero.",
  environments: "Prod only for now.",
  constraints: "Public repo: no secrets.",
  qualityBar: "Tests, CI green and review agents on every PR.",
  design: "Calm and dense; design.md at apps/web.",
  openQuestions: ["When to add a dev environment?"],
};

const markdown = (() => {
  const r = renderBrief(BRIEF_ANSWERS);
  if (!r.ok) throw new Error(`fixture brief too long: ${r.section}`);
  return r.markdown;
})();

const PR = {
  number: 612,
  url: "https://github.com/albernhagen/andy-intelligence/pull/612",
  branch: "brief/ai-20261203080000-abcd1234",
};

export async function mockBrief(page: Page) {
  let open = false;
  await page.route(`**/api/projects/${PROJECT}/brief/current`, (route) =>
    route.fulfill({
      json: {
        readable: true,
        repo: "albernhagen/andy-intelligence",
        defaultBranch: "main",
        markdown,
        answers: BRIEF_ANSWERS,
        exact: true,
        pullRequest: open ? PR : null,
      },
    }),
  );
  await page.route(`**/api/projects/${PROJECT}/brief/edit`, (route) => {
    open = true;
    return route.fulfill({
      status: 201,
      json: { status: "opened", pullRequest: PR, revised: true },
    });
  });
}
