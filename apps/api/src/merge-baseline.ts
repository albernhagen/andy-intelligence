import { createHash } from "node:crypto";
import type {
  BaselineConfig,
  BaselineConfigStore,
  ChangedFile,
  CodeHost,
  Listing,
  MergeMode,
  OpenPullRequest,
  Project,
  PullRequest,
  PullRequestCommit,
} from "@andy/contracts";
import {
  CODEOWNERS_PATHS,
  appUpdatePr,
  baselineBranch,
  baselineOwnerFiles,
  codeownersGlobs,
  compareReleaseFiles,
  isAppBaselineUpdate,
  noReleaseMatch,
  releaseMatchNote,
  withReleaseMatchNote,
  type ReleaseMatch,
} from "@andy/domain";
import { RECORD_PATH } from "../../../platform/baseline/plan.mjs";
import { BaselineRenderer, planUpdate } from "./github/baseline-render";
import { parseRecord, updateFiles } from "./github/baseline-update";
import { BASELINE_REF, BASELINE_SOURCE } from "./github/registration";
import { bounded } from "./github/webhook-bounded";
import { autoMerges } from "./merge-unowned";

/** A PR as the merge check read it. */
export interface BaselinePrFacts {
  project: Project;
  repo: string;
  pr: PullRequest;
  files: Listing<ChangedFile>;
  /** The base branch's tip; null when it couldn't be read. */
  baseSha: string | null;
}

/**
 * AI-978 (ADR-0372): for a baseline update PR the App opened and alone wrote, the changed paths
 * that keep it for Andy (empty: it may merge under the mode); null for any other PR. CODEOWNERS
 * is read from the base branch, so the PR can't unprotect a path by editing it. Reads only for
 * an update branch: one open PR page, the PR's commits, three CODEOWNERS paths. Kept out of
 * `merge.ts` for its size (max-lines).
 *
 * AI-1432: `matcher` also starts checking an update PR the App opened against the release. Nothing
 * here waits for that or reads its result, so it can't change what this returns.
 */
export async function baselineHold(
  host: CodeHost,
  at: BaselinePrFacts,
  matcher: ReleaseMatcher | null,
): Promise<string[] | null> {
  const { project, repo, pr, files } = at;
  if (pr.fromFork || baselineBranch(pr.headRef)?.kind !== "update") return null;
  const [open, commits] = await Promise.all([
    host.listOpenPullRequestSummaries(repo),
    host.listPullRequestCommits(repo, pr.number),
  ]);
  const listed = appUpdatePr(pr, open);
  if (listed) matcher?.start({ ...at, listed, commits });
  if (!isAppBaselineUpdate(pr, open, commits)) return null;
  const codeowners = await Promise.all(
    CODEOWNERS_PATHS.map((p) => host.readFile(repo, p, pr.baseRef)),
  );
  const globs = codeowners.flatMap((text) => (text === null ? [] : codeownersGlobs(text)));
  return baselineOwnerFiles(files.items, globs, project.autopilot);
}

/** Queue states a PR can leave for a merge within seconds, with no new push and no one's say. */
const MERGES_NEXT = new Set(["merge", "behind", "held", "pending"]);

/** Who asked for a merge: Andy's click, another caller, or null when no one did. */
export type Asker = "owner" | "caller" | null;

/**
 * AI-1432: whether the merge queue may merge a PR judged `state` before a required check started
 * now would finish: the queue takes it by its mode, or because someone asked.
 */
export function mayMergeNext(at: {
  state: string;
  by: Asker;
  mode: MergeMode | null;
  owned: boolean;
}): boolean {
  return MERGES_NEXT.has(at.state) && (at.by !== null || autoMerges(at.mode, at.owned));
}

/** After a check that couldn't finish, the same PR isn't read again for this long (ADR-0191). */
export const MATCH_RETRY_MS = 10 * 60_000;
/** A check past this is no match. The merge check itself waits far less (`bounded`). */
export const MATCH_DEADLINE_MS = 15_000;
/** Results kept per instance; the oldest goes first. */
const MATCH_CACHE_MAX = 200;

const prKey = (repo: string, pr: { number: number }) => `${repo.toLowerCase()}#${pr.number}`;

/** Sets the newest entry and drops the oldest past `MATCH_CACHE_MAX`. */
function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MATCH_CACHE_MAX) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

/** Fixed text, so a repeated failure doesn't rewrite the description; the error is in the log. */
const UNREADABLE = "a file or fact the check needs couldn't be read or rendered";

type MatchInput = BaselinePrFacts & {
  listed: OpenPullRequest;
  commits: Listing<PullRequestCommit>;
};

/** One check: its result, until when it holds, and whether the PR's description got it. */
interface Check {
  result: Promise<ReleaseMatch>;
  until: number;
  said: boolean;
}

/** The latest judgement of a PR: its check, and whether the PR may merge any moment. */
interface Judged {
  input: MatchInput;
  check: Promise<Check>;
  mayMerge: boolean;
}

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "release-match", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The id git gives a file's content: equal ids mean equal bytes. */
export function gitBlobSha(content: string): string {
  const body = Buffer.from(content, "utf8");
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
}

/**
 * The version a PR's record names, a full commit id, and its date: the one value the expected
 * files take from the PR, so only a plain day no later than the PR's opening. Null for any other.
 */
function recordedVersion(text: string | null, openedAt: string) {
  const record = parseRecord(text);
  const version = record?.version ?? "";
  const date = record?.updated ?? "";
  if (!/^[0-9a-f]{40}$/.test(version) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return date <= openedAt.slice(0, 10) ? { version, date } : null;
}

/**
 * AI-1432: whether an update PR holds exactly the released platform files, written on the PR's
 * description. The expected files are rendered here from the version the PR records, on the base
 * branch's tip, with the project's stored settings; every changed file is compared by git blob
 * SHA at the head. Evidence only. Anything unread or unexpected is no match, and it never throws.
 *
 * An edited description re-runs the required `release-note` check, so it is never written while
 * the queue may merge the PR: `start` begins the check during the judgement, and `say` writes the
 * result once the PR is known to wait for something else, or has merged.
 *
 * Reads per check: at most 100 source files (once per version, `BaselineRenderer`), 60 files of
 * the repo and about seven more. A finished check is kept for its head, base tip and settings; one
 * that couldn't finish is tried again after `MATCH_RETRY_MS`.
 */
export class ReleaseMatcher {
  private readonly renderer: BaselineRenderer;
  private readonly checks = new Map<string, Check>();
  private readonly judged = new Map<string, Judged>();

  constructor(
    private readonly host: CodeHost,
    /** The projects' platform files settings; null: every project follows in full. */
    private readonly configs: Pick<BaselineConfigStore, "get"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly deadlineMs = MATCH_DEADLINE_MS,
  ) {
    this.renderer = new BaselineRenderer(() => this.host);
  }

  /** Starts the PR's check, once per head, base tip and settings. Writes nothing until `say`. */
  start(input: MatchInput): void {
    const check = this.checkOf(input);
    keep(this.judged, prKey(input.repo, input.pr), { input, check, mayMerge: true });
  }

  /**
   * Writes the started check's result on the PR, unless the PR `mayMerge` any moment. Waits as
   * long as a webhook delivery can (`bounded`, 3 s); a slower check writes when it finishes,
   * unless a later judgement started by then. Never throws.
   */
  async say(repo: string, pr: PullRequest, mayMerge: boolean): Promise<void> {
    const judged = this.judged.get(prKey(repo, pr));
    if (!judged || judged.input.pr.headSha !== pr.headSha) return;
    judged.mayMerge = mayMerge;
    if (!mayMerge) await bounded("release check", this.write(judged), judged.input.project.id);
  }

  private async write(judged: Judged): Promise<void> {
    const { repo, pr, project } = judged.input;
    const check = await judged.check;
    const match = await check.result;
    const latest = this.judged.get(prKey(repo, pr)) === judged;
    if (!latest || judged.mayMerge || check.said) return;
    check.said = true;
    try {
      const note = releaseMatchNote(match, pr.headSha);
      await this.host.editPullRequestBody(repo, pr.number, (b) => withReleaseMatchNote(b, note));
    } catch (err) {
      this.retryLater(check);
      const fields = { projectId: project.id, repo, pr: pr.number, headSha: pr.headSha };
      log("WARNING", "release check not written on the PR", { ...fields, error: errorText(err) });
    }
  }

  private retryLater(check: Check): void {
    check.until = this.now().getTime() + MATCH_RETRY_MS;
  }

  private async checkOf(input: MatchInput): Promise<Check> {
    const { project, repo, pr, baseSha } = input;
    const config = await this.configOf(project.id);
    const key = [
      prKey(repo, pr),
      pr.headSha,
      baseSha,
      project.deployKind,
      project.environments,
      config === undefined ? "unreadable" : config?.updatedAt,
    ].join(":");
    const hit = this.checks.get(key);
    if (hit && this.now().getTime() < hit.until) return hit;
    const result = Promise.resolve(noReleaseMatch(UNREADABLE));
    const check: Check = { result, until: Infinity, said: false };
    check.result = this.run(input, config, () => this.retryLater(check));
    keep(this.checks, key, check);
    return check;
  }

  /** The project's settings; undefined when they couldn't be read. */
  private async configOf(projectId: string): Promise<BaselineConfig | null | undefined> {
    try {
      return this.configs ? await this.configs.get(projectId) : null;
    } catch (err) {
      log("WARNING", "platform files config read failed", { projectId, error: errorText(err) });
      return undefined;
    }
  }

  private async run(
    input: MatchInput,
    config: BaselineConfig | null | undefined,
    retryLater: () => void,
  ): Promise<ReleaseMatch> {
    const { repo, pr } = input;
    const fields = { projectId: input.project.id, repo, pr: pr.number, headSha: pr.headSha };
    let match: ReleaseMatch;
    try {
      if (config === undefined) throw new Error("the project's platform files settings are unread");
      match = await this.inTime(this.compare(input, config));
    } catch (err) {
      retryLater();
      match = noReleaseMatch(UNREADABLE);
      log("WARNING", "release check stopped", { ...fields, error: errorText(err) });
    }
    log("INFO", "release check", { ...fields, ...match });
    return match;
  }

  private async inTime<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("it took too long")), this.deadlineMs);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The comparison itself. Returns only what can't change for this head; throws for the rest. */
  private async compare(
    { project, repo, pr, files, baseSha, listed, commits }: MatchInput,
    config: BaselineConfig | null,
  ): Promise<ReleaseMatch> {
    const host = this.host;
    if (!isAppBaselineUpdate(pr, { items: [listed], complete: true }, commits)) {
      return noReleaseMatch(
        "not every commit on it is a verified commit by the App, or the list was cut short",
      );
    }
    if (baseSha === null) throw new Error("the base branch's tip is unread");
    if (!commits.items.some((c) => c.sha === pr.headSha)) throw new Error("its head moved");
    const record = await host.readFile(repo, RECORD_PATH, pr.headSha);
    const recorded = recordedVersion(record, listed.createdAt);
    if (!recorded) return noReleaseMatch(`its ${RECORD_PATH} names no version with a valid date`);
    const { version, date } = recorded;
    const onMain = await host.headContains(BASELINE_SOURCE, BASELINE_REF, version);
    if (onMain === null) throw new Error("the version couldn't be looked up");
    if (!onMain) {
      return noReleaseMatch(`the version it records isn't on ${BASELINE_SOURCE} ${BASELINE_REF}`);
    }
    const [head, at] = await Promise.all([
      host.listTree(repo, pr.headSha),
      this.renderer.at(project, version),
    ]);
    if (!head) throw new Error("the head's files are unread");
    const to = { project, config, repo, tip: baseSha, sha: version, date };
    const { plan, have, overrides } = await planUpdate(host, at, to);
    const expected = updateFiles(plan, at.rendered, {
      source: BASELINE_SOURCE,
      sha: version,
      ref: BASELINE_REF,
      date,
      deployKind: project.deployKind,
      overrides,
    })
      // A file the base already has byte for byte is in no diff.
      .filter((f) => have.get(f.path) !== f.content)
      .map((f) => ({ path: f.path, sha: gitBlobSha(f.content) }));
    const match = compareReleaseFiles(files, head, expected);
    // The file list isn't pinned to a commit: it counts only if the head stayed where it was.
    const again = await host.getPullRequest(repo, pr.number);
    if (again?.headSha !== pr.headSha) throw new Error("its head moved while it was read");
    return match;
  }
}
