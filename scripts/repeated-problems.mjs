#!/usr/bin/env node
/* global fetch, AbortSignal, console */
// The "Repeated problems" PR check (AI-519): asks the control plane to sweep this PR's project
// for repeated problems (`POST /review/repeated-problems`, Actions OIDC token, ADR-0019 pattern)
// and shows its pending proposals as check annotations and in the log, with a notice when this PR
// is one of the evidence PRs. Informational: every outcome, an outage included, exits 0.
//
// Env: CONTROL_PLANE_URL (empty: skip), ACTIONS_ID_TOKEN_REQUEST_URL and
// ACTIONS_ID_TOKEN_REQUEST_TOKEN (from `id-token: write`).
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 20_000;
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
const SOURCE_LABEL = { review_findings: "PR reviews", agent_tasks: "agent tasks" };

/** Only well-formed entries, so nothing but slugs and numbers reaches the summary. */
export function cleanProblems(problems) {
  if (!Array.isArray(problems)) return [];
  return problems.filter(
    (p) =>
      p &&
      typeof p.kind === "string" &&
      SLUG.test(p.kind) &&
      Object.hasOwn(SOURCE_LABEL, p.source) &&
      Number.isInteger(p.count) &&
      p.count > 0 &&
      typeof p.thisPr === "boolean",
  );
}

/** The job summary's Markdown and the annotations, from the control plane's answer. */
export function report(answer, base) {
  const projectId =
    typeof answer?.projectId === "string" && SLUG.test(answer.projectId) ? answer.projectId : null;
  const problems = cleanProblems(answer?.problems);
  const inbox = projectId ? `${base}/p/${projectId}/inbox` : base;
  const notices = problems
    .filter((p) => p.thisPr)
    .map(
      (p) =>
        `::notice title=Repeated problem::This PR is one of ${p.count} with \`${p.kind}\` review findings; a rule for it waits in the Inbox: ${inbox}`,
    );
  if (problems.length > 0) {
    notices.push(
      `::notice title=Repeated problems::${problems.length} repeated problem(s) in this project: ${problems.map((p) => p.kind).join(", ")}. Check this PR for them; proposed rules wait in the Inbox: ${inbox}`,
    );
  }
  const lines = ["## Repeated problems", ""];
  if (problems.length === 0) {
    lines.push("No repeated problems waiting for a decision in this project.");
  } else {
    lines.push(
      `Problems seen again and again in this project, each with a proposed \`AGENTS.md\` rule waiting in the [Inbox](${inbox}). Check this PR for them.`,
      "",
      "| Problem | Seen on | This PR |",
      "| --- | --- | --- |",
      ...problems.map(
        (p) =>
          `| \`${p.kind}\` | ${p.count} ${SOURCE_LABEL[p.source]} | ${p.thisPr ? "yes" : ""} |`,
      ),
    );
  }
  // A sweep not run here may have run recently, still be running, or have failed: say only that.
  lines.push(
    "",
    answer?.swept === true
      ? "Swept just now."
      : "Not swept by this check (a sweep ran recently, is still running, or failed), so this list is the last stored one.",
  );
  return { summary: `${lines.join("\n")}\n`, notices };
}

async function main(env = process.env, fetchImpl = fetch) {
  const warn = (msg) => console.log(`::warning title=repeated-problems::${msg}`);
  const base = env.CONTROL_PLANE_URL;
  if (!base) return console.log("No control plane URL: not checked.");
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL)
    return warn("no Actions OIDC token (fork or Dependabot PR)");
  try {
    const idRes = await fetchImpl(
      `${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(base)}`,
      {
        headers: { authorization: `bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!idRes.ok) return warn(`no Actions OIDC token (HTTP ${idRes.status})`);
    const { value } = await idRes.json();
    const res = await fetchImpl(`${base}/review/repeated-problems`, {
      method: "POST",
      headers: { authorization: `Bearer ${value}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return warn(`control plane answered HTTP ${res.status}`);
    const { summary, notices } = report(await res.json(), base);
    // Annotations and the log only: the answer is network data, so it never reaches a file.
    for (const n of notices) console.log(n);
    console.log(summary);
  } catch (err) {
    warn(`could not reach the control plane: ${err instanceof Error ? err.name : "error"}`);
  }
}

export { main };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
