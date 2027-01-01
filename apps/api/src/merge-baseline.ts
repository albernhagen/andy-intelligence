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
  MAX_HEAD_HOLD_MS,
  appUpdatePr,
  baselineBranch,
  baselineOwnerFiles,
  codeownersGlobs,
  compareReleaseFiles,
  isAppBaselineUpdate,
  noReleaseMatch,
  releaseMatchNote,
  withReleaseMatchNote,
  type QueueJudge,
  type ReleaseMatch,
} from "@andy/domain";
import { RECORD_PATH } from "../../../platform/baseline/plan.mjs";
import { BaselineRenderer, planUpdate } from "./github/baseline-render";
import { parseRecord, updateFiles } from "./github/baseline-update";
import { platformFilesSettings } from "./github/platform-files-settings";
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
 * AI-1432: `matcher` also keeps what was read of an update PR the App opened, for its release
 * check. The check itself runs later (`ReleaseMatcher.say`), so it can't change what this returns.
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
  if (listed) matcher?.saw({ ...at, listed, commits });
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

/** What a judgement says about whether the merge queue takes the PR. */
interface QueueView {
  state: string;
  by: Asker;
  mode: MergeMode | null;
  owned: boolean;
}

/**
 * AI-1432: whether the merge queue may merge a PR judged so before a required check started now
 * would finish: the queue takes it by its mode, or because someone asked.
 */
function mayMergeNext(at: QueueView): boolean {
  return MERGES_NEXT.has(at.state) && (at.by !== null || autoMerges(at.mode, at.owned));
}

/**
 * After a check that couldn't finish, the same PR isn't read again for this long (ADR-0191),
 * unless it merged or left the merge queue: then nothing may judge it again.
 */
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

type PrHead = Pick<PullRequest, "number" | "headSha">;

type MatchInput = BaselinePrFacts & {
  listed: OpenPullRequest;
  commits: Listing<PullRequestCommit>;
};

/** One check: its result, until when it holds, and whether the PR's description got it. */
interface Check {
  result: Promise<ReleaseMatch>;
  until: number;
  /** A read failed or its deadline passed: its "no match" says nothing about the files. */
  unfinished: boolean;
  said: boolean;
}

/** The latest judgement of a PR. */
interface Judged {
  input: MatchInput;
  /** Whether the PR may merge any moment, so its description isn't edited. */
  mayMerge: boolean;
  /** The queue's merge of this head was refused, and it hasn't been judged since. */
  refused: boolean;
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
 * An edited description re-runs the required `release-note` check, so it isn't written while the
 * queue may merge the PR within moments. The result is written once the PR waits for something
 * else, has merged, was refused or dropped by the queue, or is still not clean `MAX_HEAD_HOLD_MS`
 * after it opened. The check starts only when its result will be written: one left running between
 * requests, where Cloud Run slows the CPU but not the clock, can miss its deadline for no reason.
 *
 * Reads per check: at most 100 source files (once per version, `BaselineRenderer`), 60 files of
 * the repo and about seven more. A finished check is kept for its head, base tip and settings. One
 * that couldn't finish is run once more before its result is written, then again after
 * `MATCH_RETRY_MS`.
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

  /** Keeps what a judgement read of the PR, for `say`. Reads and writes nothing. */
  saw(input: MatchInput): void {
    const key = prKey(input.repo, input.pr);
    const was = this.judged.get(key);
    const refused = was?.refused === true && was.input.pr.headSha === input.pr.headSha;
    keep(this.judged, key, { input, mayMerge: true, refused });
  }

  /** The PR's merge was refused: the next `say` at this head writes. */
  refused(repo: string, pr: PrHead): void {
    const judged = this.judgedAt(repo, pr);
    if (judged) judged.refused = true;
  }

  /**
   * Checks the PR and writes the result on it, unless the queue may merge it any moment. `at`: how
   * it was just judged; null: it merged, or the queue dropped it. Waits as long as a webhook
   * delivery can (`bounded`, 3 s); a slower check writes when it finishes, unless a later
   * judgement started by then. Never throws.
   */
  async say(repo: string, pr: PrHead, at: QueueView | null): Promise<void> {
    const judged = this.judgedAt(repo, pr);
    if (!judged) return;
    judged.mayMerge = at !== null && mayMergeNext(at) && !this.waitedOut(judged, at.state);
    judged.refused = false;
    if (judged.mayMerge) return;
    await bounded("release check", this.write(judged, at === null), judged.input.project.id);
  }

  /** The PR's latest judgement, when it was of this head. */
  private judgedAt(repo: string, pr: PrHead): Judged | null {
    const judged = this.judged.get(prKey(repo, pr));
    return judged?.input.pr.headSha === pr.headSha ? judged : null;
  }

  /**
   * Whether a PR the queue could still take has waited enough. After a refused merge the queue
   * drops it, except a conflict (`behind`), which it syncs. A PR that isn't clean long after it
   * opened may never be.
   */
  private waitedOut({ input, refused }: Judged, state: string): boolean {
    if (refused && state !== "behind") return true;
    const openFor = this.now().getTime() - Date.parse(input.listed.createdAt);
    return state !== "merge" && openFor > MAX_HEAD_HOLD_MS;
  }

  /** `last`: nothing may judge the PR again, so a check that couldn't finish isn't left at that. */
  private async write(judged: Judged, last: boolean): Promise<void> {
    const { repo, pr, project } = judged.input;
    let check = await this.checkOf(judged.input);
    let match = await check.result;
    if (check.unfinished && (last || !check.said)) {
      check = await this.checkOf(judged.input, check);
      match = await check.result;
    }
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

  /** The PR's check, once per head, base tip and settings; a new one in place of `failed`. */
  private async checkOf(input: MatchInput, failed: Check | null = null): Promise<Check> {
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
    if (hit && hit !== failed && this.now().getTime() < hit.until) return hit;
    const result = Promise.resolve(noReleaseMatch(UNREADABLE));
    const check: Check = { result, until: Infinity, unfinished: false, said: false };
    check.result = this.run(input, config, () => {
      check.unfinished = true;
      this.retryLater(check);
    });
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
    unfinished: () => void,
  ): Promise<ReleaseMatch> {
    const { repo, pr } = input;
    const fields = { projectId: input.project.id, repo, pr: pr.number, headSha: pr.headSha };
    let match: ReleaseMatch;
    try {
      if (config === undefined) throw new Error("the project's platform files settings are unread");
      match = await this.inTime(this.compare(input, config));
    } catch (err) {
      unfinished();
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
      deployKind: platformFilesSettings(project).deployKind,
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

/**
 * The merge queue's side of the release check: a merge, a refused merge and a drop each leave the
 * PR with its result. A dropped PR is judged once more, since the drop may follow no judgement of
 * its head, or one by another instance; only one with no ticket, as every update PR is.
 */
export function withReleaseCheck(
  releases: () => ReleaseMatcher | null,
  judge: QueueJudge,
): QueueJudge {
  return {
    ...judge,
    merge: async (repo, entry, headSha) => {
      const result = await judge.merge(repo, entry, headSha);
      const pr = { number: entry.number, headSha };
      if (result.merged) await releases()?.say(repo, pr, null);
      else releases()?.refused(repo, pr);
      return result;
    },
    needsYou: async (repo, entry, reason, flag, note) => {
      await judge.needsYou(repo, entry, reason, flag, note);
      const matcher = releases();
      if (!matcher || note === "held" || entry.ticketKey) return;
      const now = await judge.judge(repo, entry);
      if (now.state === "gone") return;
      await matcher.say(repo, { number: entry.number, headSha: now.headSha }, null);
    },
  };
}
