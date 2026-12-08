#!/usr/bin/env node
// Release-note check (AI-159, ADR-0121): a PR into the default branch must carry the release-note
// block ("What changed:", "How it works:", optional "Needs you:") within its word caps. The parser
// is the domain's own (`packages/domain/src/release-note.ts`), imported with Node's type
// stripping, so the check and the control plane read the block the same way.
//
// It also checks the required sections (AI-666, `PR_SECTIONS`: Summary, Risks, How verified),
// so build, App and session PRs share one format. Nothing else (AI-417): the before-and-after
// screenshot table is written by the screenshot report (AI-464), and never fails a PR.
//
// Reads the PR from the event file ($GITHUB_EVENT_PATH), never from an interpolated expression:
// the description is untrusted text. Dependabot PRs and PRs into other branches are skipped.
// Exits 1 with one line per problem.
//
// In the baseline source repo only (AI-522, ADR-0204), a `Catch-up:` line names the
// platform/baseline/catch-up.json entries the change needs, or "none". A missing or empty line
// counts as "none" (automated PRs carry no boilerplate); only an id that isn't in the file fails.
// Managed repos never see that rule.
import { readFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import {
  parseReleaseNote,
  PR_SECTIONS,
  prSectionProblems,
} from "../packages/domain/src/release-note.ts";

/** Authors whose PRs never carry a note (their merges are listed by title, as "no note"). */
export const SKIPPED_AUTHORS = ["dependabot[bot]"];

const ROOT = new URL("../", import.meta.url);

/** The baseline source repo and its catch-up ids, read from this script's own checkout. */
export function sourceContext() {
  const read = (p) => JSON.parse(readFileSync(new URL(p, ROOT), "utf8"));
  const source = read("platform/baseline/manifest.json").source;
  let catchUpIds = [];
  try {
    catchUpIds = read("platform/baseline/catch-up.json").entries.map((e) => e.id);
  } catch {
    // No catch-up file at this pin: any named id is unknown.
  }
  return { source, catchUpIds };
}

/** Problems with the description's `Catch-up:` line (AI-522); empty when it is fine. */
export function catchUpProblems(body, catchUpIds) {
  const line = /^\s*catch-up:[ \t]*(.*)$/im.exec(body ?? "");
  // Everything from a template comment's opening on is ignored (no regex HTML filtering).
  const raw = line?.[1] ?? "";
  const cut = raw.indexOf("<!--");
  const value = (cut >= 0 ? raw.slice(0, cut) : raw).trim();
  // Missing or empty reads as "none", so automated PRs never go red on boilerplate.
  if (!value || /^none\b/i.test(value)) return [];
  const ids = value.split(/[\s,]+/).filter(Boolean);
  const unknown = ids.filter((id) => !catchUpIds.includes(id.replace(/^`|`$/g, "")));
  return unknown.length
    ? [`"Catch-up:" names ${unknown.join(", ")}, not in platform/baseline/catch-up.json.`]
    : [];
}

/** @returns {{ ok: boolean, lines: string[] }} */
export function check(event, ctx = null) {
  const pass = (line) => ({ ok: true, lines: [line] });
  const pr = event?.pull_request;
  if (!pr) return pass("Not a pull request: nothing to check.");
  if (SKIPPED_AUTHORS.includes(pr.user?.login)) {
    return pass(`Skipped: PRs by ${pr.user.login} carry no release note.`);
  }
  const defaultBranch = event.repository?.default_branch;
  if (defaultBranch && pr.base?.ref !== defaultBranch) {
    return pass(`Skipped: this PR targets ${pr.base?.ref}, not ${defaultBranch}.`);
  }
  const { problems } = parseReleaseNote(pr.body ?? "");
  const sections = prSectionProblems(pr.body ?? "");
  // A checkout without the baseline files can't be the source: the catch-up rule is skipped.
  let context = ctx;
  if (!context) {
    try {
      context = sourceContext();
    } catch {
      context = { source: "", catchUpIds: [] };
    }
  }
  const repo = (event.repository?.full_name ?? "").toLowerCase();
  const inSource = repo !== "" && repo === context.source.toLowerCase();
  const catchUp = inSource ? catchUpProblems(pr.body, context.catchUpIds) : [];
  if (problems.length === 0 && sections.length === 0 && catchUp.length === 0) {
    return pass("Release note and sections: OK.");
  }
  const lines = [];
  if (problems.length > 0) {
    lines.push(
      "Release note (AI-159): fix the block in the PR description, then edit it to re-run.",
      ...problems.map((p) => `- ${p}`),
      'Format: "What changed:" (≤25 words), "How it works:" (≤45), optional "Needs you:" (≤25).',
    );
  }
  if (sections.length > 0) {
    lines.push(
      "Sections (AI-666): every PR description has these headings, each with text.",
      ...sections.map((p) => `- ${p}`),
      `Format: ${PR_SECTIONS.map((s) => `"## ${s.heading}"`).join(", ")}.`,
    );
  }
  if (catchUp.length > 0) {
    lines.push(
      "Catch-up (AI-522): fix the line in the PR description, then edit it to re-run.",
      ...catchUp.map((p) => `- ${p}`),
    );
  }
  return { ok: false, lines };
}

function main() {
  const path = process.env.GITHUB_EVENT_PATH;
  const event = path ? JSON.parse(readFileSync(path, "utf8")) : null;
  const { ok, lines } = check(event);
  for (const line of lines) process.stdout.write(`${ok ? "" : "::error::"}${line}\n`);
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stdout.write(`::error::${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
