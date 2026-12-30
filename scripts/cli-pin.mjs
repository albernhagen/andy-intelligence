// When the baseline CLI needs a new release tag (AI-973). The CLI runs from a tag
// (`npx -y github:<source>#vX.Y.Z`) and applies the rulesets and files it ships with. A change to
// what it ships, left on an old tag, never reaches managed repos: v1.3.0 kept applying retired
// required checks to protect-main. So a change to those files must pin a newer tag in
// `BASELINE_CLI`; the control plane creates that tag at the merge commit (AI-416, ADR-0168).
// Docs that show the command must name the pinned tag. Pure functions;
// scripts/cli-pin.test.mjs applies both rules to the checkout.

/** The file whose `BASELINE_CLI` names the CLI's tag. */
export const PIN_FILE = "platform/baseline/files.mjs";

// What the npx package runs or reads (package.json `files`), less tests.
const SHIPPED = /^platform\/baseline\/|^scripts\/(git-env|postinstall)\.mjs$/;

/** True when `file` (repo-relative) is part of what the CLI runs or applies. */
export function shipsInCli(file) {
  return SHIPPED.test(file) && !file.endsWith(".test.mjs");
}

const PIN = /^export const BASELINE_CLI = "npx -y github:[\w.-]+\/[\w.-]+#(v\d+\.\d+\.\d+)";$/m;

/** The tag `BASELINE_CLI` pins in the pin file's text, or null. */
export function pinTag(text) {
  return (text && PIN.exec(text)?.[1]) ?? null;
}

const parts = (tag) => tag.slice(1).split(".").map(Number);

/** True when release tag `a` is a later version than `b`. */
function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  const i = x.findIndex((n, k) => n !== y[k]);
  return i !== -1 && x[i] > y[i];
}

/**
 * Why this change can't merge as it is, or null. `changed`: the paths it touches; `baseTag`,
 * `headTag`: the pinned tag before and after it (null when the pin file has none).
 */
export function pinBumpProblem({ changed, baseTag, headTag }) {
  const shipped = changed.filter(shipsInCli);
  if (shipped.length === 0 || baseTag === null) return null;
  if (headTag === null) return `${PIN_FILE} pins no vX.Y.Z tag in BASELINE_CLI`;
  if (newer(headTag, baseTag)) return null;
  const listed = shipped.slice(0, 5).join(", ") + (shipped.length > 5 ? ", ..." : "");
  return (
    `This change touches what the baseline CLI ships (${listed}) but BASELINE_CLI pins ` +
    `${headTag}. Pin a tag newer than ${baseTag} in ${PIN_FILE} and ` +
    `packages/domain/src/onboarding.ts; the control plane creates it when this merges (AI-973).`
  );
}

/** Docs whose commands must follow the pin: not history (build log, spikes) or ADRs. */
export function isLiveDoc(file) {
  return (
    file.endsWith(".md") &&
    (file === "README.md" || file.startsWith("docs/")) &&
    !/^docs\/(?:build-log|spikes)\//.test(file) &&
    !/\/adr\//.test(file)
  );
}

const DOC_TAG = /github:albernhagen\/andy-intelligence#(v\d+\.\d+\.\d+)/g;

/** `file:line: names vX, not the pinned vY` for each CLI command in `text` on another tag. */
export function staleDocTags(file, text, tag) {
  return text
    .split("\n")
    .flatMap((line, i) =>
      [...line.matchAll(DOC_TAG)]
        .filter((m) => m[1] !== tag)
        .map((m) => `${file}:${i + 1}: names ${m[1]}, not the pinned ${tag}`),
    );
}

/**
 * The commit to compare this checkout with. `parents`: `git rev-list --parents -n 1 HEAD`
 * output (HEAD then its parents); `fork`: where HEAD left origin/main, or null. The fork point
 * when there is one and it isn't HEAD. Else a merge commit's first parent: CI's PR merge commit
 * (`check` fetches depth 2, no origin/main) has the base first. Else HEAD (on main), so only
 * uncommitted work is checked. Null when nothing could be read.
 */
export function pickBase({ parents, fork }) {
  const shas = (parents ?? "").trim().split(/\s+/).filter(Boolean);
  const head = shas[0] ?? null;
  // The fork point first: a branch's own "merge main" commit also has two parents, and its first
  // is the branch, not main (AI-1416).
  if (fork && fork !== head) return fork;
  if (shas.length === 3) return shas[1];
  return head;
}
