import type { CodeHost } from "@andy/contracts";
import { listed, shown, uncheckedWhy, type HeadToJudge } from "./gate-manifest";
import { couldBringModuleIn, readGoMod } from "./packages-go";
import { reviewedGoModules } from "./packages-review";

/**
 * Which `go.mod` changes the gate may merge without Andy (AI-1475, ADR-0739), as `gate-manifest.ts`
 * does for `package.json`. An agent's PR that adds a Go module waits for him unless dependency
 * review passed on this head and its security review looked that module up at that version. So does
 * one whose other lines could bring a module in (`couldBringModuleIn`). `go.work` can replace
 * modules too. Any other change to these
 * files, a raised version included, holds nothing, as before. It applies in every mode: no Go file
 * is on the protected lists.
 *
 * Fail closed: a file that can't be read, or is deleted or a link, holds the PR. Go follows a link,
 * so a later change to the file it names would pass here unseen.
 */

/** Exact case: Go reads no other spelling. */
const GO_MOD = /(^|\/)go\.(mod|work)$/;
/** Files read per PR (ADR-0028: two host reads each, and one of the file list); more are held. */
export const MAX_GO_MODS = 10;

export interface GoModVerdict {
  /** Changed files that hold the PR. */
  held: string[];
  /** One line per held file. */
  notes: string[];
}

interface GoModChange {
  held: string[];
  /** Modules the file newly requires, as `<module>@<version>`. */
  added: string[];
}

/** What a change from `base` (null: a new file, or unread) to `head` does. */
export function goModChange(base: string | null, head: string | null): GoModChange {
  if (head === null) return { held: ["it is deleted, or couldn't be read"], added: [] };
  const [was, now] = [readGoMod(base ?? ""), readGoMod(head)];
  if (!was || !now) return { held: ["its content couldn't be read"], added: [] };
  return {
    held: couldBringModuleIn(was.rest, now.rest)
      ? ["it adds or removes a replacement of a module, or has a line that couldn't be read"]
      : [],
    added: [...now.requires]
      .filter(([module]) => !was.requires.has(module))
      .map(([module, { version }]) => `${module}@${version}`),
  };
}

/** The PR head's plain files; none when the list can't be read. */
async function regularFiles(host: Pick<CodeHost, "listTree">, { repo, pr }: HeadToJudge) {
  const tree = await host.listTree(repo, pr.headSha).catch(() => null);
  return new Set((tree?.files ?? []).filter((f) => f.mode.startsWith("100")).map((f) => f.path));
}

/** Judges each `go.mod` and `go.work` the PR changes. Reads nothing when it changes none. */
export async function judgeGoMods(
  host: Pick<CodeHost, "readFile" | "reviewComment" | "listTree">,
  head: HeadToJudge,
): Promise<GoModVerdict> {
  const paths = head.files.flatMap((f) => (GO_MOD.test(f.path) ? [f.path] : []));
  const files = paths.length > 0 ? await regularFiles(host, head) : new Set();
  const changes = await Promise.all(
    paths.map(async (path, i): Promise<GoModChange & { path: string }> => {
      if (i >= MAX_GO_MODS) {
        return { path, held: [`only ${MAX_GO_MODS} such files are read`], added: [] };
      }
      try {
        const [base, text] = await Promise.all([
          host.readFile(head.repo, path, head.pr.baseRef),
          host.readFile(head.repo, path, head.pr.headSha),
        ]);
        const change = goModChange(base, text);
        if (text !== null && !files.has(path)) {
          change.held.push("it isn't known to be a plain file (it may be a link)");
        }
        return { path, ...change };
      } catch {
        return { path, held: ["it couldn't be read"], added: [] };
      }
    }),
  );
  const added = [...new Set(changes.flatMap((c) => c.added))];
  const unchecked =
    added.length > 0
      ? await uncheckedWhy(host, head, added, reviewedGoModules).catch(
          () => `it adds ${listed(added)}, and the security review's comment couldn't be read`,
        )
      : null;
  const verdict: GoModVerdict = { held: [], notes: [] };
  for (const { path, held, added: names } of changes) {
    const why = names.length > 0 && unchecked ? [...held, unchecked] : held;
    if (why.length === 0) continue;
    verdict.held.push(path);
    verdict.notes.push(`${shown(path)}: ${why.join("; ")}`);
  }
  return verdict;
}
