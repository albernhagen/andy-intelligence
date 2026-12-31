import type { RepoTree } from "../entities";

const refFiles = new WeakMap<object, Map<string, Map<string, string>>>();

/**
 * Test seam (AI-1432): one ref's own files, by `<repo, lower-cased>@<ref>` then path, per fake
 * host, so a PR's head and its base can differ. A ref not listed reads the repo's files.
 */
export function fakeRefFiles(host: object): Map<string, Map<string, string>> {
  let files = refFiles.get(host);
  if (!files) refFiles.set(host, (files = new Map()));
  return files;
}

/** Git's id for a file's content: the SHA-1 of `blob <bytes>\0<content>`. */
async function blobId(content: string): Promise<string> {
  const body = new TextEncoder().encode(content);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array([...head, ...body]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The in-memory code host's `listTree`: every file a plain one (`100644`). */
export async function fakeTree(files: ReadonlyMap<string, string>): Promise<RepoTree> {
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    paths: entries.map(([path]) => path),
    files: await Promise.all(
      entries.map(async ([path, text]) => ({ path, mode: "100644", sha: await blobId(text) })),
    ),
    truncated: false,
  };
}
