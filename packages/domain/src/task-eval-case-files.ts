import { TASK_EVAL_LIMITS, TaskEvalCase, type CodeHost } from "@andy/contracts";
import { DomainError } from "./errors";

/** Task eval case files (AI-700, ADR-0245): where they live and how one is read and checked. */

export const TASK_EVAL_CASES_DIR = "platform/evals/tasks";

/** What starting a run needs to read the case files. */
export type CaseReader = Pick<CodeHost, "getRepo" | "listFiles" | "readFile" | "branchSha">;

/** A case file, checked; or why it can't be used. */
export type LoadedCase = { id: string; case: TaskEvalCase } | { id: string; problem: string };

/** The case files on the platform repo's default branch, by id, checked; at most the cap. */
export async function loadTaskEvalCases(codeHost: CaseReader, repo: string): Promise<LoadedCase[]> {
  const info = await codeHost.getRepo(repo);
  if (!info)
    throw new DomainError("code_host_unavailable", `can't read ${repo} to find the eval cases`);
  const files = (await codeHost.listFiles(repo, TASK_EVAL_CASES_DIR, info.defaultBranch)) ?? [];
  const ids = files
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort()
    .slice(0, TASK_EVAL_LIMITS.caseFiles);
  return Promise.all(
    ids.map(async (id): Promise<LoadedCase> => {
      const text = await codeHost.readFile(
        repo,
        `${TASK_EVAL_CASES_DIR}/${id}.json`,
        info.defaultBranch,
      );
      return parseCase(id, text);
    }),
  );
}

/** One case file's text, checked: its `id` must be its file name. */
export function parseCase(id: string, text: string | null): LoadedCase {
  if (text === null) return { id, problem: "the case file is gone" };
  if (text.length > TASK_EVAL_LIMITS.caseBytes) {
    return { id, problem: `the case file is over ${TASK_EVAL_LIMITS.caseBytes} bytes` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { id, problem: "the case file isn't JSON" };
  }
  const parsed = TaskEvalCase.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      id,
      problem: `the case file doesn't match the case format (${first?.path.join(".") ?? "root"}: ${first?.message ?? "invalid"})`,
    };
  }
  if (parsed.data.id !== id) return { id, problem: "the case's id isn't its file name" };
  return { id, case: parsed.data };
}
