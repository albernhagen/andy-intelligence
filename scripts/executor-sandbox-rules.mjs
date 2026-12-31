// The rules a task's Bash sandbox must hold when its permission profile gives it more than a build
// has or starts it with no click: the integrator (AI-1307) and a spike with web search (AI-1472).

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * AI-1490 (ADR-0752): every folder in `base` but the current user's own, for the sandbox's
 * denyWrite: Claude Code leaves /home writable, and the runner image ships more than one home
 * there. The user's own can't be listed: the checkout is inside it, and a denyWrite beats that.
 * Claude Code hides it instead (blockReadsOutsideWorkingDirectories). Links are left out: what
 * they point at is denied by its own path.
 */
export function otherHomes(base = "/home", own = basename(homedir())) {
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== own)
      .map((entry) => join(base, entry.name))
      .sort();
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

/** Adds `homes` to a sandbox's denyWrite. */
export function denyHomes({ filesystem }, homes = []) {
  if (filesystem) filesystem.denyWrite = [...(filesystem.denyWrite ?? []), ...homes];
}

/** Why the sandbox is unsafe, or [] when it holds: Bash can't leave it, and it holds no credential. */
export const sandboxProblems = (sandbox) => [...heldProblems(sandbox), ...scrubProblems(sandbox)];

/** Bash held in a sandbox that can't be skipped, nothing excluded, a strict network allowlist. */
function heldProblems(sandbox) {
  const problems = [];
  const held = sandbox.enabled && sandbox.failIfUnavailable;
  if (!held || sandbox.allowUnsandboxedCommands !== false) {
    problems.push("Bash is not held in the sandbox");
  }
  const excluded = sandbox.excludedCommands ?? [];
  if (!Array.isArray(excluded) || excluded.length > 0) {
    problems.push("commands are excluded from the sandbox");
  }
  const network = sandbox.network ?? {};
  if (!network.strictAllowlist || !network.allowManagedDomainsOnly) {
    problems.push("the sandbox's network isn't a strict allowlist");
  }
  return problems;
}

/** Every SCRUBBED credential denied to sandboxed commands. */
function scrubProblems(sandbox) {
  const envVars = sandbox.credentials?.envVars ?? [];
  const scrubbed = new Set(envVars.filter((v) => v.mode === "deny").map((v) => v.name));
  const unscrubbed = SCRUBBED.filter((name) => !scrubbed.has(name));
  return unscrubbed.length > 0 ? [`credentials not denied: ${unscrubbed.join(", ")}`] : [];
}

/** The credentials that sandbox must deny, at least: the model's and GitHub's. */
const SCRUBBED = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];
