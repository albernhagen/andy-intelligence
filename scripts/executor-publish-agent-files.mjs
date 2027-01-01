// Executor publish (AI-1575, ADR-0792), the agent rules files: CLAUDE.md and AGENTS.md hold the
// rules every agent follows, and only Andy merges a PR that changes one. A build, a fix or an
// update from main therefore publishes an edit to one only when its result names the rule or
// command that changed. Any other edit is dropped from the change here and kept as a note, which
// the control plane stores for the project's weekly catch-up PR. Git's own view of the change
// decides what was edited, never the agent's words; agent text is flattened before markdown.
import { neutralize } from "./executor-publish-body.mjs";

/** Caps, as `AGENT_FILE_LIMITS` in packages/contracts/src/entities/agent-files.ts (a test holds them equal). */
export const AGENT_FILE_LIMITS = { files: 10, path: 300, reason: 300, edit: 1000 };

/** Whether a path is an agent rules file, in any folder (`KEPT_PATHS` names the same files). */
export const isAgentFile = (path) => /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(path);

/** The reasons a result states for its edits to such files, by path; malformed ones are left out. */
export function statedReasons(output) {
  const edits = Array.isArray(output?.agentFileEdits) ? output.agentFileEdits : [];
  const stated = new Map();
  for (const e of edits.slice(0, AGENT_FILE_LIMITS.files)) {
    if (e?.changed !== "rule" && e?.changed !== "command") continue;
    if (typeof e.file !== "string" || typeof e.reason !== "string" || !e.reason.trim()) continue;
    const reason = e.reason.trim().slice(0, AGENT_FILE_LIMITS.reason);
    stated.set(e.file.replace(/^\.\//, ""), { changed: e.changed, reason });
  }
  return stated;
}

/**
 * The other rules file name in the same folder. Repos link CLAUDE.md to AGENTS.md, so an agent may
 * name the one it opened while git shows the other: its reason must not be lost over that.
 */
const linkedName = (path) =>
  path.replace(/[^/]+$/, (name) => (/^agents/i.test(name) ? "CLAUDE.md" : "AGENTS.md"));

/**
 * Splits a change's entries: agent rules files with a stated reason stay (`stated`), the others
 * are `dropped`, and `rest` is what may be published. `keep(path)` lifts a file that needs no
 * reason: one a fix puts back as main has it, or a sync's conflicted file, which the path checks
 * judge.
 */
export function splitAgentFiles(entries, output, keep = () => false) {
  const reasons = statedReasons(output);
  const changed = new Set(entries.map((e) => e.path));
  const reasonFor = (path) => {
    const linked = linkedName(path);
    return reasons.get(path) ?? (changed.has(linked) ? undefined : reasons.get(linked));
  };
  const stated = [];
  const dropped = [];
  for (const e of entries.filter((x) => isAgentFile(x.path))) {
    const why = reasonFor(e.path);
    if (why) stated.push({ file: e.path, ...why });
    else if (!keep(e.path)) dropped.push(e);
  }
  return { stated, dropped, rest: entries.filter((e) => !dropped.includes(e)) };
}

/** The words an edit added and removed, one run per line (`+ …`, `- …`), from a porcelain word diff. */
export function changedWords(wordDiff) {
  const at = wordDiff.search(/^@@/m);
  if (at === -1) return "";
  return wordDiff
    .slice(at)
    .split("\n")
    .filter((l) => /^[+-]./.test(l))
    .map((l) => `${l[0]} ${l.slice(1).trim()}`)
    .join("\n")
    .slice(0, AGENT_FILE_LIMITS.edit);
}

/** The dropped edits as notes, read from the index that holds the whole change over `base`. */
export function agentFileNotes({ git, gitEnv, base, dropped }) {
  const diff = ["diff", "--cached", "--no-ext-diff", "--no-renames", "-U0"];
  return dropped.slice(0, AGENT_FILE_LIMITS.files).map(({ path, status }) => {
    const words = git(
      ["--literal-pathspecs", ...diff, "--word-diff=porcelain", base, "--", path],
      gitEnv,
    );
    const nothing = status === "D" ? "(deleted the file)" : "(no words changed)";
    return {
      file: path.slice(0, AGENT_FILE_LIMITS.path),
      edit: changedWords(words) || nothing,
    };
  });
}

/** Puts each dropped file back as `base` has it, in the index and the checkout. */
export function restoreAgentFiles({ git, base, dropped }) {
  for (const { path, status } of dropped) {
    if (status === "A") git(["--literal-pathspecs", "rm", "-q", "-f", "--", path]);
    else git(["--literal-pathspecs", "checkout", "-q", base, "--", path]);
  }
}

/** Why a change with nothing left to publish is refused: the next try must name the rule. */
export const ONLY_AGENT_FILES =
  "the change edits only CLAUDE.md or AGENTS.md files and names no changed rule or command (agentFileEdits in the result), so nothing is left to publish";

/** One plain line of untrusted text: no newline, raw HTML, mention or backtick. */
const line = (text) =>
  neutralize(String(text).replace(/\s+/g, " ").replace(/</g, "&lt;").trim()).replace(/`/g, "'");

/**
 * What the PR says about its agent rules files: why each edit it keeps is there, and which edits
 * were left out. Empty when the change touched none.
 */
export function agentFilesNotice({ stated = [], notes = [] }) {
  const out = [];
  if (stated.length > 0) {
    out.push(
      "> **Changes the rules for agents.** Why, in the agent's words:",
      ...stated.map((s) => `> - \`${line(s.file)}\` (${s.changed}): ${line(s.reason)}`),
      "",
    );
  }
  if (notes.length > 0) {
    out.push(
      "> **Left out: edits to rules files for agents.** The task named no changed rule or command, so the platform dropped these edits and keeps each as a note for the project's next weekly update of these files, in a pull request of its own:",
      ...notes.map((n) => `> - \`${line(n.file)}\``),
      "",
    );
  }
  return out;
}

/** The PR comment a fix or an update from main leaves; null when it touched no such file. */
export function agentFilesComment({ stated = [], notes = [], runId }) {
  const notice = agentFilesNotice({ stated, notes });
  return notice.length === 0
    ? null
    : [...notice, `From agent task \`${runId}\` (ADR-0792).`].join("\n");
}
