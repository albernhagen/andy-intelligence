import { createHash } from "node:crypto";
import type { RepoClient } from "./base";

/**
 * Whether a merge commit holds exactly the clean merge of its two parents (AI-1571), so no one's
 * own edits are lost with it. GitHub has no call that merges two old commits without writing a
 * branch, so the merge is worked out here from their trees, and for a file both sides changed,
 * from GitHub's patches. Anything this can't work out for sure counts as not clean.
 */

/** At most this many files changed on both sides are merged line by line (ADR-0191). */
const MAX_BOTH_CHANGED = 10;
const PLAIN_MODES = ["100644", "100755"];

/** The merge commit and its parents: the one on the pull request and the one merged into it. */
export interface MergeCommit {
  merge: string;
  ours: string;
  theirs: string;
}

interface Entry {
  mode: string;
  sha: string;
}
type Tree = Map<string, Entry>;

/** One change of a patch: `removed` lines of the old file at line `at` (from 0) become `added`. */
interface Edit {
  at: number;
  removed: number;
  added: string[];
}

/** Every file of a commit by path; throws when GitHub cut the list short. */
async function treeOf({ octokit, repo }: RepoClient, commit: string): Promise<Tree> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    ...repo,
    tree_sha: commit,
    recursive: "1",
  });
  if (data.truncated) throw new Error(`the tree of ${commit} is cut short`);
  const files = data.tree.filter((e) => e.type !== "tree");
  return new Map(files.map((e) => [e.path, { mode: e.mode, sha: e.sha }]));
}

/** What `head` changed since its merge base with `other`: that base, and each edited file. */
async function changesOf({ octokit, repo }: RepoClient, other: string, head: string) {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
    ...repo,
    basehead: `${other}...${head}`,
    per_page: 1,
  });
  // GitHub lists at most 300 files: one that isn't listed has no patch here, so it isn't clean.
  const edited = (data.files ?? []).filter((f) => f.status === "modified");
  return {
    base: data.merge_base_commit.sha,
    patches: new Map(edited.map((f) => [f.filename, f.patch])),
  };
}

/** A patch's changes; null when it says anything but lines kept, removed or added. */
function editsOf(patch: string): Edit[] | null {
  const edits: Edit[] = [];
  let line = 0;
  let current: Edit | null = null;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(,0)?/.exec(text);
    if (hunk) {
      // A hunk that removes and keeps nothing names the line before it.
      line = Number(hunk[1]) - (hunk[2] ? 0 : 1);
      current = null;
    } else if (text.startsWith(" ")) {
      line++;
      current = null;
    } else if (text.startsWith("-") || text.startsWith("+")) {
      if (!current) edits.push((current = { at: line, removed: 0, added: [] }));
      if (text.startsWith("+")) current.added.push(text.slice(1));
      else {
        current.removed++;
        line++;
      }
    } else return null; // "\ No newline at end of file", or no patch text.
  }
  return edits;
}

/** The Git object id of `text` with `edits` made; null when two edits touch, as Git's conflict. */
function editedSha(text: string, edits: readonly Edit[]): string | null {
  const lines = text.split("\n");
  const out: string[][] = [];
  let from = 0;
  for (const [i, e] of edits.toSorted((a, b) => a.at - b.at).entries()) {
    if (i > 0 && e.at <= from) return null;
    out.push(lines.slice(from, e.at), e.added);
    from = e.at + e.removed;
  }
  const body = Buffer.from([...out, lines.slice(from)].flat().join("\n"));
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
}

/** Whether `merged` is `base` with both sides' edits, none of them touching. */
async function mergesCleanly(
  { octokit, repo }: RepoClient,
  file: { base: Entry; ours: Entry; theirs: Entry; merged: Entry },
  patches: { ours: string | undefined; theirs: string | undefined },
): Promise<boolean> {
  const { base, ours, theirs, merged } = file;
  if (!PLAIN_MODES.includes(base.mode)) return false;
  if ([ours, theirs, merged].some((e) => e.mode !== base.mode)) return false;
  const oursEdits = editsOf(patches.ours ?? "");
  const theirsEdits = editsOf(patches.theirs ?? "");
  if (!oursEdits || !theirsEdits) return false;
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/blobs/{file_sha}", {
    ...repo,
    file_sha: base.sha,
  });
  const text = Buffer.from(data.content, "base64").toString("utf8");
  // Each side's own file first: it shows the patch is whole and was read right.
  return (
    editedSha(text, oursEdits) === ours.sha &&
    editedSha(text, theirsEdits) === theirs.sha &&
    editedSha(text, [...oursEdits, ...theirsEdits]) === merged.sha
  );
}

const same = (a: Entry | undefined, b: Entry | undefined) =>
  a?.sha === b?.sha && a?.mode === b?.mode;

/** Throws when a read fails or is cut short: the caller can't tell then. */
export async function isCleanMerge(client: RepoClient, commit: MergeCommit): Promise<boolean> {
  const { ours: oursSha, theirs: theirsSha } = commit;
  const mine = await changesOf(client, theirsSha, oursSha);
  const [base, ours, theirs, merged] = await Promise.all([
    treeOf(client, mine.base),
    treeOf(client, oursSha),
    treeOf(client, theirsSha),
    treeOf(client, commit.merge),
  ]);
  const both: { path: string; base: Entry; ours: Entry; theirs: Entry; merged: Entry }[] = [];
  for (const path of new Set([base, ours, theirs, merged].flatMap((t) => [...t.keys()]))) {
    const [b, o, t, m] = [base.get(path), ours.get(path), theirs.get(path), merged.get(path)];
    if (same(o, b) || same(t, b) || same(o, t)) {
      // At most one side changed it, or both did the same: that side's file is the merge.
      if (!same(m, same(o, b) ? t : o)) return false;
    } else if (b && o && t && m) both.push({ path, base: b, ours: o, theirs: t, merged: m });
    else return false; // Added, moved or deleted on one side and changed on the other.
  }
  if (both.length === 0) return true;
  if (both.length > MAX_BOTH_CHANGED) return false;
  const main = await changesOf(client, oursSha, theirsSha);
  for (const { path, ...file } of both) {
    const patches = { ours: mine.patches.get(path), theirs: main.patches.get(path) };
    if (!(await mergesCleanly(client, file, patches))) return false;
  }
  return true;
}
