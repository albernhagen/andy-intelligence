import type { CodeHost } from "@andy/contracts";
import { listed, shown, uncheckedWhy, type HeadToJudge } from "./gate-manifest";
import { readGoMod } from "./packages-go";
import { reviewedGoModules } from "./packages-review";

/**
 * Which `go.mod` changes the gate may merge without Andy (AI-1475, ADR-0739), as `gate-manifest.ts`
 * does for `package.json`. An agent's PR that adds a Go module waits for him unless dependency
 * review passed on this head and its security review looked that module up at that version. So does
 * one that gains a line which could bring a module in another way: a replacement by anything but a
 * folder, or a line this can't read. `go.work` can replace modules too. Any other change to these
 * files, a raised version included, holds nothing, as before. It applies in every mode: no Go file
 * is on the protected lists.
 *
 * Fail closed: a file that can't be read, or is deleted, holds the PR.
 */

/** Exact case: Go reads no other spelling. */
const GO_MOD = /(^|\/)go\.(mod|work)$/;
/** Files read per PR (ADR-0028: two host reads each); more are held. */
export const MAX_GO_MODS = 10;

/** Lines that bring in no module, and a replacement by a folder (`review-go-modules.mjs` has the same). */
const HARMLESS =
  /^(\/\/|(module|go|toolchain|tool|godebug|retract|exclude|use|ignore)\s+[^\s(]|(tool|godebug|retract|exclude|use|ignore)\s*\($|\)$|(replace\s+)?\S+(\s+v\S+)?\s+=>\s+\.{1,2}\/\S*$)/;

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
  const had = new Set(was.rest);
  const odd = now.rest.some((line) => !had.has(line) && !HARMLESS.test(line));
  return {
    held: odd ? ["it replaces a module, or has a line that couldn't be read"] : [],
    added: [...now.requires]
      .filter(([module]) => !was.requires.has(module))
      .map(([module, { version }]) => `${module}@${version}`),
  };
}

/** Judges each `go.mod` and `go.work` the PR changes. Reads nothing when it changes none. */
export async function judgeGoMods(
  host: Pick<CodeHost, "readFile" | "reviewComment">,
  head: HeadToJudge,
): Promise<GoModVerdict> {
  const paths = head.files.flatMap((f) => (GO_MOD.test(f.path) ? [f.path] : []));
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
        return { path, ...goModChange(base, text) };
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
