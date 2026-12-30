import type {
  BaselineConfigStore,
  CodeHost,
  Project,
  RepoSettingMethod,
  WorkTracker,
} from "@andy/contracts";
import {
  baselineBranch,
  projectForRepo,
  resolveBaseline,
  systemReasonOf,
  type BaselineManifestView,
} from "@andy/domain";
import { BASELINE_CLI } from "../../../../platform/baseline/files.mjs";
import {
  applySections,
  CONFIG_FILES,
  checkSections,
  configFor,
  parseConfig,
  SECTIONS,
  type Gh,
  type SectionResult,
} from "../../../../platform/baseline/github.mjs";
import { RECORD_PATH } from "../../../../platform/baseline/plan.mjs";
import { parseRecord } from "./baseline-drift";
import { BASELINE_REF, BASELINE_SOURCE, DATA_NOTE } from "./registration";
import { SOURCE_NEEDS_YOU_TITLE, SOURCE_RULESET_FILE, sourceRulesetSteps } from "./source-ruleset";
import { requiredChecks, withPinnedChecks, type Ruleset } from "./settings-checks";
import { openUpdateVersions } from "./update-pr-version";
import {
  limitedAnswer,
  limitedError,
  limitedRow,
  queueSettingsRetry,
  rejudgeOpenPrs,
  retryOrFlag,
  settingsNeedsYouNote,
  type SettingsRetry,
} from "./settings-retry";

/**
 * Baseline settings rollout (AI-429, ADR-0173). When the App creates a baseline CLI release tag
 * (AI-416), the control plane applies the GitHub settings from that commit
 * (`platform/baseline/github/*.json`) to every registered project repo with the App's identity,
 * the same sections `apply` writes with Andy's login. The source repo keeps its own settings
 * (Andy's `apply`): the App never edits the rules that guard its own merges and tags.
 *
 * AI-585: each repo gets its project's platform files configuration (ADR-0217) through `resolveBaseline`:
 * required checks of off workflows dropped, off rules left out, kept-local rules left as the repo
 * has them. A config that can't be read fails that repo (Needs-you), never applies without it.
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "settings-rollout", ...fields }));
}

/**
 * At most this many repos per release, side by side, all within `ROLLOUT_DEADLINE_MS`, so the
 * webhook answers inside Cloud Run's 60 s request timeout (CPU is throttled after a response, so
 * the work can't move after it; the webhook runs it last). The rest are named on their project's
 * Needs-you ticket with the `apply` command.
 */
export const MAX_ROLLOUT_REPOS = 10;
export const ROLLOUT_DEADLINE_MS = 25_000;
/**
 * AI-577: one repo's apply after a merge runs inside the webhook delivery, which GitHub times out
 * at 10 s and the first delivery is the only attempt; past this the repo goes on Needs-you with
 * its `apply` command (adversarial review). AI-1285: only the fallback when the apply can't be
 * queued; the queued apply has `ROLLOUT_DEADLINE_MS` and retries a timeout.
 */
export const MERGE_FOLLOW_UP_DEADLINE_MS = 8_000;
/** AI-1141: a queued follow-up has the queue delivery's time (60 s), not the webhook's. */
export const QUEUED_FOLLOW_UP_DEADLINE_MS = 20_000;
/**
 * AI-694: dropping stale required checks when an update PR opens runs inside the open (a web
 * request, or the source-moved webhook's auto update), so it gets a short bound of its own.
 */
export const BEFORE_MERGE_DEADLINE_MS = 3_000;
/**
 * The whole delivery's budget, from its arrival, for the steps before the apply plus the apply;
 * the rest of GitHub's 10 s is left for the Needs-you ticket (Firestore) and the response. With
 * nothing left the apply times out at once and the repo goes on Needs-you (adversarial review).
 */
export const MERGE_DELIVERY_BUDGET_MS = 8_500;

/** No tag in it: one open ticket per project, whatever the release (see `needsYou`). */
export const NEEDS_YOU_TITLE = "Platform GitHub settings not applied";
/** The title before AI-689: a ticket opened under it is still the project's one ticket. */
// eslint-disable-next-line glossary/terms -- the old stored title, matched, never shown anew
export const LEGACY_NEEDS_YOU_TITLE = "Baseline GitHub settings not applied";
const isSettingsTicket = (title: string) =>
  title === NEEDS_YOU_TITLE || title === LEGACY_NEEDS_YOU_TITLE;
const CLOSED = new Set(["done", "cancelled"]);

type Unfinished = { repo: string; error: string; limited?: boolean };

/**
 * An update PR at source commit `sha`; `recorded`: the version the repo's `.andy/baseline.json`
 * records (null: none, so nothing is retired).
 */
type OpenedUpdate = { repo: string; sha: string; recorded: string | null };

const limitedFlag = (limited: boolean | undefined) => (limited ? { limited: true } : {});

const applyLine = (repo: string) => `${BASELINE_CLI} apply ${repo}`;

/** The ticket body without `repo`'s reason and `apply` lines (AI-694: that repo is applied). */
const dropRepo = (body: string, repo: string) =>
  body
    .split("\n")
    .filter((l) => l !== applyLine(repo) && !l.startsWith(`- ${repo}: `))
    .join("\n");

/** What a Needs-you ticket says about these repos: why each failed, then its `apply` command. */
function repoLines(tag: string, rows: Unfinished[]): string[] {
  return [
    `The App couldn't apply the ${tag} platform GitHub settings:`,
    "",
    ...rows.map((r) => `- ${r.repo}: ${r.error.slice(0, 500)}`),
    "",
    "```bash",
    ...rows.map((r) => applyLine(r.repo)),
    "```",
  ];
}

/**
 * AI-705: what one settings write changed, in words Settings → Platform files shows after Apply
 * settings: the ruleset or label by name, or the group of repo settings.
 */
export function describeWrite(method: string, subpath: string, body: unknown): string {
  const name =
    body && typeof body === "object" && typeof (body as { name?: unknown }).name === "string"
      ? (body as { name: string }).name
      : null;
  if (subpath.startsWith("rulesets")) return name ? `Ruleset "${name}"` : "Rulesets";
  if (subpath.startsWith("labels")) return name ? `Label "${name}"` : "Labels";
  if (subpath.startsWith("actions/")) return "Actions permissions";
  if (
    subpath.startsWith("vulnerability-alerts") ||
    subpath.startsWith("automated-security-fixes") ||
    subpath.startsWith("code-scanning/") ||
    (subpath === "" && body && typeof body === "object" && "security_and_analysis" in body)
  )
    return "Security settings";
  if (subpath === "") return "Repo settings";
  return `${method} ${subpath}`;
}

/** A deadline flag plus, when the caller wants them, the settings written so far (AI-705). */
type Stop = { expired: boolean; writes?: string[]; limited?: boolean };
const newStop = (): Stop & { writes: string[] } => ({ expired: false, writes: [] });

/** `limited`: GitHub's API limit stopped it (AI-966), so it is retried rather than flagged. */
type Outcome =
  | { repo: string; result: "applied"; sections: SectionResult[]; changed?: string[] }
  | {
      repo: string;
      result: "incomplete";
      sections: SectionResult[];
      error: string;
      limited?: boolean;
    }
  | {
      repo: string;
      result: "failed" | "timed_out" | "over_cap";
      error: string;
      limited?: boolean;
    };
type Failed = Exclude<Outcome, { result: "applied" }>;

export type RepoRollout =
  | {
      repo: string;
      result: "applied";
      sections: SectionResult[];
      /** AI-705: settings the App wrote, in words; empty when they already matched. */
      changed?: string[];
      /** AI-705: the Needs-you ticket this apply closed. */
      closedTicket?: string | null;
    }
  | {
      repo: string;
      result: "incomplete";
      sections: SectionResult[];
      error: string;
      ticket: string | null;
      limited?: boolean;
      /** AI-966: when the queued retry after GitHub's API limit runs; absent when none. */
      retryAt?: string;
    }
  | {
      repo: string;
      result: "failed" | "timed_out" | "over_cap";
      error: string;
      ticket: string | null;
      limited?: boolean;
      retryAt?: string;
    };

/** Every registered repo but the source, de-duplicated (case-insensitive), sorted. */
export function rolloutRepos(projects: Project[], source = BASELINE_SOURCE): string[] {
  const seen = new Map<string, string>();
  for (const p of projects) {
    for (const r of p.repos) {
      const key = r.toLowerCase();
      if (key !== source.toLowerCase() && !seen.has(key)) seen.set(key, r);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export { SOURCE_NEEDS_YOU_TITLE };

/**
 * A merged update PR's source commit prefix (`baseline/update-<sha7>`, or `-<config8>` after it
 * when it wrote overrides: AI-585), or null for any other branch.
 */
export function updateBranchSha(headRef: string): string | null {
  const branch = baselineBranch(headRef);
  return branch?.kind === "update" ? branch.sha7 : null;
}

export class SettingsRollout {
  constructor(
    private readonly codeHost: Pick<
      CodeHost,
      | "readFile"
      | "readRepoSetting"
      | "writeRepoSetting"
      | "listChangedFiles"
      | "listCommitsBetween"
    >,
    private readonly tracker: Pick<
      WorkTracker,
      "listProjects" | "listTickets" | "createTicket" | "updateTicket"
    >,
    private readonly deadlineMs = ROLLOUT_DEADLINE_MS,
    /** AI-585: the projects' baseline configs; null: every repo gets the full baseline. */
    private readonly configs: Pick<BaselineConfigStore, "get"> | null = null,
    /** AI-966: where a rate-limited apply queues its retry (else Needs-you); AI-995: and the pass. */
    private readonly retry: SettingsRetry | null = null,
  ) {}

  /** Applies the settings at source commit `sha` to every registered repo. Never throws. */
  async rollOut(sha: string, tag: string): Promise<RepoRollout[]> {
    let projects: Project[];
    let config: ReturnType<typeof parseConfig>;
    try {
      projects = await this.tracker.listProjects();
      config = await this.configAt(sha);
    } catch (err) {
      log("ERROR", "settings rollout failed to start", { sha, tag, error: String(err) });
      return [];
    }
    const repos = rolloutRepos(projects);
    const now = repos.slice(0, MAX_ROLLOUT_REPOS);
    const later = repos.slice(MAX_ROLLOUT_REPOS);
    const outcomes: Outcome[] = await Promise.all(
      now.map((repo) => this.withDeadline(repo, tag, (stop) => this.applyTo(repo, config, stop))),
    );
    for (const repo of later) {
      const error = `over the ${MAX_ROLLOUT_REPOS}-repo cap for one release`;
      outcomes.push({ repo, result: "over_cap", error });
    }
    const left = await this.afterFailures(
      projects,
      tag,
      outcomes.flatMap((o) => (o.result === "applied" ? [] : [o])),
      1,
    );
    const results = outcomes.map((o): RepoRollout =>
      o.result === "applied" ? o : (left.find((r) => r.repo === o.repo) ?? { ...o, ticket: null }),
    );
    log("INFO", "settings rollout done", {
      sha,
      tag,
      results: results.map((r) => ({ repo: r.repo, result: r.result })),
    });
    return rejudgeOpenPrs(this.retry, projects, results);
  }

  /**
   * AI-577: a managed repo merged its platform files update PR (`baseline/update-<sha7>`), so its
   * workflows now match that baseline: apply the settings (ruleset required checks included)
   * from the source commit its merged `.andy/baseline.json` records, which must start with the
   * branch's sha7 and be on the source's main. One repo, deadline-bounded; failures go on the project's Needs-you ticket.
   * Returns null when it isn't such a merge. Never throws.
   */
  async afterUpdateMerge(pr: {
    repo: string;
    headRef: string;
    mergeSha: string;
  }): Promise<RepoRollout | null> {
    const short = updateBranchSha(pr.headRef);
    if (!short || pr.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) return null;
    let projects: Project[];
    try {
      projects = await this.tracker.listProjects();
    } catch (err) {
      log("ERROR", "update-merge settings apply failed to start", { ...pr, error: String(err) });
      return null;
    }
    if (!projectForRepo(projects, pr.repo)) return null;
    const label = `platform files ${short}`;
    const outcome = await this.withDeadline(pr.repo, label, (stop) =>
      this.applyRecord(pr.repo, pr.mergeSha, short, stop),
    );
    const result = await this.settle(projects, label, outcome);
    log("INFO", "update-merge settings apply done", { ...pr, result: result.result });
    return result;
  }

  /**
   * AI-694: "Apply settings" from Settings → Platform files (and MCP `apply_baseline_settings`): the
   * same apply as after an update merge, for the version the repo's `.andy/baseline.json` records
   * at `ref` (its default branch). Retries one that timed out or was refused, with no command to
   * run. Success closes the project's Needs-you ticket once it names no other repo. Null when it
   * isn't a managed repo. AI-966: `attempt` counts the tries after GitHub's API limit (a queued
   * retry passes its own); a rate-limited apply queues the next. Never throws.
   */
  async applyRecorded(repo: string, ref: string, attempt = 1): Promise<RepoRollout | null> {
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) return null;
    let projects: Project[];
    try {
      projects = await this.tracker.listProjects();
    } catch (err) {
      log("ERROR", "settings apply failed to start", { repo, error: String(err) });
      return null;
    }
    if (!projectForRepo(projects, repo)) return null;
    const outcome = await this.withDeadline(repo, "recorded platform files version", (stop) =>
      this.applyRecord(repo, ref, null, stop),
    );
    const result = await this.settle(projects, "recorded platform files version", outcome, attempt);
    log("INFO", "recorded settings apply done", { repo, result: result.result });
    return result;
  }

  /**
   * Applies the source main's settings to `repo`, required checks narrowed to those the version
   * its `.andy/baseline.json` records at `ref` also requires (AI-577). That version must be a full
   * sha (starting with `short` when given) and a commit on the source's main.
   */
  private async applyRecord(repo: string, ref: string, short: string | null, stop: Stop) {
    const record = parseRecord(await this.codeHost.readFile(repo, RECORD_PATH, ref));
    const version = record?.version ?? "";
    if (!/^[0-9a-f]{40}$/.test(version) || (short !== null && !version.startsWith(short))) {
      throw new Error(
        `${RECORD_PATH} at ${ref.slice(0, 40)} doesn't name platform files version ${short ?? "a commit"}`,
      );
    }
    // The record is the managed repo's text: only a commit on the source's main counts (a fork
    // PR's commit is readable through the source too, and could carry weaker rules).
    const range = await this.codeHost.listCommitsBetween(BASELINE_SOURCE, version, BASELINE_REF);
    if (range?.status !== "ahead" && range?.status !== "identical") {
      throw new Error(
        `platform files version ${version.slice(0, 7)} is not a commit on ${BASELINE_SOURCE}'s ${BASELINE_REF}`,
      );
    }
    const [tip, pinned] = await Promise.all([this.configAt(BASELINE_REF), this.configAt(version)]);
    return this.applyTo(repo, withPinnedChecks(tip, pinned), stop);
  }

  /**
   * One repo's outcome to Needs-you: a failure goes on the project's ticket; success takes the
   * repo off it, closes it when no repo is left (AI-694), and queues an open PR pass (AI-995).
   */
  private async settle(
    projects: Project[],
    label: string,
    outcome: Outcome,
    attempt = 1,
  ): Promise<RepoRollout> {
    if (outcome.result !== "applied") {
      const [result] = await this.afterFailures(projects, label, [outcome], attempt);
      return result ?? { ...outcome, ticket: null };
    }
    await rejudgeOpenPrs(this.retry, projects, [outcome]);
    const project = projectForRepo(projects, outcome.repo);
    if (!project) return outcome;
    try {
      const open = (await this.tracker.listTickets(project.id, { needsAttention: true })).find(
        (t) => isSettingsTicket(t.title) && !t.archived && !CLOSED.has(t.stage),
      );
      if (!open) return outcome;
      const others = open.body
        .split("\n")
        .filter((l) => l.startsWith(`${BASELINE_CLI} apply `) && l !== applyLine(outcome.repo));
      const change =
        others.length > 0
          ? { fields: { body: dropRepo(open.body, outcome.repo) } }
          : {
              fields: { needsAttention: false, needsYouReason: null },
              stage: { to: "done" as const, forced: true, reason: "The App applied the settings." },
            };
      await this.tracker.updateTicket(project.id, open.id, change, "system");
      if (others.length === 0) return { ...outcome, closedTicket: open.key };
    } catch (err) {
      log("ERROR", "settings needs-you ticket not settled", {
        projectId: project.id,
        error: String(err),
      });
    }
    return outcome;
  }

  /**
   * AI-966: failed repos to their next step: one GitHub's API limit stopped is retried after the
   * reset with no ticket (a wait isn't Andy's task); the rest go on the project's Needs-you ticket.
   */
  private afterFailures(
    projects: Project[],
    label: string,
    failed: Failed[],
    attempt: number,
  ): Promise<RepoRollout[]> {
    const projectOf = (repo: string) => projectForRepo(projects, repo)?.id ?? null;
    return retryOrFlag(failed, attempt, projectOf, this.retry, (rows) =>
      this.needsYou(projects, label, rows),
    );
  }

  /**
   * AI-966: queues the project's next settings try after GitHub's API limit (`settings-retry.ts`).
   * When none is left or the queue refuses it, the `limited` repos go on the project's Needs-you
   * ticket instead, so a limit that outlasts every try still reaches Andy. Never throws.
   */
  async retryLater(projectId: string, attempt: number, limited: Unfinished[]) {
    const at = await queueSettingsRetry(this.retry, projectId, attempt);
    if (at) return at;
    const project = (await this.tracker.listProjects().catch(() => [])).filter(
      (p) => p.id === projectId,
    );
    const rows = limited.map((f) => limitedRow({ ...f, limited: true }, attempt));
    await this.needsYou(project, "recorded platform files version", rows);
    return null;
  }

  /**
   * AI-577: the App never writes the source's settings (ADR-0173; Andy kept that, Dec 6). When a
   * merged source PR changes a ruleset file, Andy gets one Needs-you ticket with the commands at
   * that merge and a link to the rulesets page. One changed-files read per merge. Never throws.
   */
  async afterSourceMerge(pr: {
    number: number;
    mergeSha: string;
    budgetMs?: number;
  }): Promise<string | null> {
    // Inline fallback, for when the queue is missing or refused the check: bounded by what's left
    // of the delivery; a redelivery runs this again (it is idempotent: one open ticket, refreshed).
    const budgetMs = pr.budgetMs ?? MERGE_FOLLOW_UP_DEADLINE_MS;
    if (budgetMs <= 0) {
      log("WARNING", "source ruleset check skipped: no time left; redeliver to retry", pr);
      return null;
    }
    try {
      return await this.sourceRulesetTicket(pr, budgetMs);
    } catch (err) {
      log("ERROR", "source ruleset needs-you failed", { ...pr, error: String(err) });
      return null;
    }
  }

  /**
   * AI-1141: the queued source ruleset check, with a queue delivery's time. Throws when the
   * changed files or the ticket can't be read or written, so the queue delivers it again.
   */
  async finishSourceMerge(pr: { number: number; mergeSha: string }): Promise<string | null> {
    return this.sourceRulesetTicket(pr, QUEUED_FOLLOW_UP_DEADLINE_MS);
  }

  private async sourceRulesetTicket(
    pr: { number: number; mergeSha: string },
    budgetMs: number,
  ): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const files = await Promise.race([
        this.codeHost.listChangedFiles(BASELINE_SOURCE, pr.number),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("changed files not read in time")), budgetMs);
        }),
      ]);
      const changed = files.items.some(
        (f) => SOURCE_RULESET_FILE.test(f.path) || SOURCE_RULESET_FILE.test(f.previousPath ?? ""),
      );
      if (!changed) return null;
      const project = projectForRepo(await this.tracker.listProjects(), BASELINE_SOURCE);
      if (!project) return null;
      const steps = sourceRulesetSteps(pr);
      const open = (await this.tracker.listTickets(project.id, { needsAttention: true })).find(
        (t) => t.title === SOURCE_NEEDS_YOU_TITLE && !t.archived && !CLOSED.has(t.stage),
      );
      // The newest merge's commands replace the old ones: applying it applies every earlier change.
      const ticket = open
        ? await this.tracker.updateTicket(
            project.id,
            open.id,
            { fields: { body: steps } },
            "system",
          )
        : await this.tracker.createTicket(
            project.id,
            {
              title: SOURCE_NEEDS_YOU_TITLE,
              type: "chore",
              body: steps,
              needsAttention: true,
              needsYouReason: systemReasonOf(
                "todo",
                `A merged PR changed the platform ruleset: apply it to ${BASELINE_SOURCE} with the commands in the description.`,
                new Date(),
              ),
            },
            "system",
          );
      log("INFO", "source ruleset changed: needs-you ticket", { ...pr, ticket: ticket.key });
      return ticket.key;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The settings config at source commit `sha` (a full or abbreviated sha, or a branch). */
  async configAt(sha: string) {
    // Side by side (AI-694): one after another, two of these ate most of a merge's 8.5 s budget.
    const read = await Promise.all(
      CONFIG_FILES.map((f) =>
        this.codeHost.readFile(BASELINE_SOURCE, `platform/baseline/github/${f}`, sha),
      ),
    );
    const texts = new Map<string, string>();
    for (const [i, f] of CONFIG_FILES.entries()) {
      const text = read[i];
      if (text == null) throw new Error(`${BASELINE_SOURCE}@${sha.slice(0, 7)} has no ${f}`);
      texts.set(f, text);
    }
    // AI-585: the commit, so a project's config resolves against the manifest at it.
    return { ...parseConfig((f) => texts.get(f)!), sourceSha: sha };
  }

  /**
   * The repo's project's resolved baseline config, or null when it has none (or no project).
   * Reads the manifest at the config's source commit only for a project with a config.
   */
  private async projectBaseline(repo: string, base: ReturnType<typeof parseConfig>) {
    if (!this.configs) return null;
    const project = projectForRepo(await this.tracker.listProjects(), repo);
    const config = project ? await this.configs.get(project.id) : null;
    if (!config) return null;
    const sha = typeof base.sourceSha === "string" ? base.sourceSha : null;
    if (!sha)
      throw new Error("no source commit to resolve the platform files configuration against");
    const text = await this.codeHost.readFile(
      BASELINE_SOURCE,
      "platform/baseline/manifest.json",
      sha,
    );
    if (text === null) throw new Error(`${BASELINE_SOURCE}@${sha.slice(0, 7)} has no manifest`);
    return resolveBaseline(JSON.parse(text) as BaselineManifestView, config);
  }

  /**
   * Applies the sections to one repo. Refuses the source repo here too, not only in the repo
   * list, and makes no write once `stop.expired` is set (the deadline passed).
   */
  async applyTo(repo: string, base: ReturnType<typeof parseConfig>, stop: Stop = newStop()) {
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) {
      throw new Error("the App never writes the platform source repo's settings");
    }
    const config = configFor(base, repo, BASELINE_SOURCE, {
      project: await this.projectBaseline(repo, base),
    });
    return applySections(
      this.ghFor(repo, stop),
      repo,
      config,
      SECTIONS.map((s) => s.name),
    );
  }

  /**
   * AI-694: a managed repo's platform files update PR at source commit `sha` (the source's main tip)
   * just opened. When the repo's live ruleset requires a check its recorded baseline required and
   * this one doesn't (a retired check), that PR's workflows never report it and the PR could
   * never merge, since the full settings only follow the merge (AI-577). Then the ruleset (only that section) is written now as the
   * merge would write it: retired checks go and their successors are required at once. It fails
   * closed: until the update PR merges, other PRs wait on checks only its workflows run; nothing
   * is left unrequired, so a PR that closes unmerged weakens nothing (adversarial review). A
   * project that keeps its own required checks (AI-585) is left alone. Failures go on the
   * project's Needs-you ticket, except a timeout or GitHub's API limit, which queues the
   * project's settings retry (AI-1409; `retryUpdateOpened` runs it). The write is the merge's own
   * (custom required checks go then too, unless the project keeps its rule). `attempt`: a queued
   * try's number; absent when the PR just opened. Returns null when it isn't a managed repo or
   * has no recorded version. Never throws.
   */
  async beforeUpdateMerge(pr: OpenedUpdate, attempt?: number): Promise<RepoRollout | null> {
    if (pr.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) return null;
    const recorded = pr.recorded ?? "";
    if (!/^[0-9a-f]{40}$/.test(recorded) || recorded === pr.sha) return null;
    let projects: Project[];
    try {
      projects = await this.tracker.listProjects();
    } catch (err) {
      log("ERROR", "update-open check drop failed to start", { ...pr, error: String(err) });
      return null;
    }
    if (!projectForRepo(projects, pr.repo)) return null;
    const label = `platform files ${pr.sha.slice(0, 7)}`;
    const outcome = await this.withDeadline(pr.repo, label, async (stop) => {
      // The record is the repo's text: only a commit on the source's main counts (security review).
      const range = await this.codeHost.listCommitsBetween(BASELINE_SOURCE, recorded, BASELINE_REF);
      if (range?.status !== "ahead" && range?.status !== "identical") return [];
      const [base, before] = await Promise.all([this.configAt(pr.sha), this.configAt(recorded)]);
      const config = configFor(base, pr.repo, BASELINE_SOURCE, {
        project: await this.projectBaseline(pr.repo, base),
      });
      const ruleset = config.ruleset as Ruleset & { name: string };
      const kept = (config.keepLiveRules as string[] | undefined) ?? [];
      if (kept.includes(`${ruleset.name}/required_status_checks`)) return [];
      const gh = this.ghFor(pr.repo, stop);
      const [now] = await checkSections(gh, pr.repo, config, ["ruleset"]);
      if (now?.status === "unreadable") throw new Error(now.error ?? "ruleset: unreadable");
      const want = requiredChecks(config);
      const live = now?.live ? requiredChecks({ ...config, ruleset: now.live }) : new Set<string>();
      // Retired: required by the recorded baseline, not by the new one. A check the repo added
      // itself is never one, so it never triggers this write (security review).
      const known = requiredChecks(before);
      const retired = [...live].filter((c) => known.has(c) && !want.has(c));
      if (retired.length === 0) return [];
      log("INFO", "retired required checks replaced", { ...pr, retired });
      return applySections(gh, pr.repo, config, ["ruleset"]);
    });
    // The first try's success leaves the ticket as it is: the merge's apply settles it. So does a
    // queued try that wrote nothing: the repo's row may be another apply's, which this step
    // didn't redo (adversarial review).
    if (outcome.result === "applied" && (attempt === undefined || !outcome.changed?.length))
      return outcome;
    return this.settle(projects, label, outcome, attempt ?? 1);
  }

  /**
   * AI-1409: a queued settings try (`attempt`) reached `repo` while its update PR on `branch` is
   * open: the same step as when it opened, for that PR's version (`openUpdateVersions`). A write
   * takes the repo off the Needs-you ticket (nothing to write leaves it); a timeout or GitHub's limit queues the next try.
   * Null when nothing runs. Throws when a record can't be read (the caller retries a limited read).
   */
  async retryUpdateOpened(repo: string, defaultBranch: string, branch: string, attempt: number) {
    const pr = await openUpdateVersions(this.codeHost, repo, defaultBranch, branch);
    return pr ? this.beforeUpdateMerge({ repo, ...pr }, attempt) : null;
  }

  /** Settings calls limited to `repo`; no write once `stop.expired` is set. */
  private ghFor(repo: string, stop: Stop): Gh {
    const prefix = `repos/${repo}`;
    return async (method, path, body) => {
      if (method !== "GET" && stop.expired) throw new Error("deadline passed: write skipped");
      if (path !== prefix && !path.startsWith(`${prefix}/`)) {
        throw new Error(`settings call outside ${repo}: ${path}`);
      }
      const subpath = path.slice(prefix.length + 1);
      const res =
        method === "GET"
          ? await this.codeHost.readRepoSetting(repo, subpath)
          : await this.codeHost.writeRepoSetting(repo, method as RepoSettingMethod, subpath, body);
      if (!res) throw new Error(`the App isn't installed on ${repo}`);
      // AI-966: GitHub's API limit, not a missing permission: the apply is retried, not flagged.
      if (limitedAnswer(res)) stop.limited = true;
      if (method !== "GET" && res.status < 300 && stop.writes) {
        const what = describeWrite(method, subpath, body);
        if (!stop.writes.includes(what)) stop.writes.push(what);
      }
      return res;
    };
  }

  private async withDeadline(
    repo: string,
    tag: string,
    work: (stop: Stop) => Promise<SectionResult[]>,
  ): Promise<Outcome> {
    if (this.deadlineMs <= 0) {
      // No time left in the delivery (AI-577): don't start, so nothing is cut off half-written.
      log("WARNING", "settings apply skipped: no time left", { repo, tag });
      return { repo, result: "timed_out", error: "no time left in the webhook delivery" };
    }
    const stop = newStop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        stop.expired = true;
        resolve("timeout");
      }, this.deadlineMs);
    });
    try {
      const sections = await Promise.race([work(stop), timeout]);
      if (sections === "timeout") {
        const error = `not done within ${this.deadlineMs / 1000} s`;
        log("ERROR", "settings rollout timed out", { repo, tag });
        return { repo, result: "timed_out", error, ...limitedFlag(stop.limited) };
      }
      const left = sections.filter((s) => s.status !== "ok");
      if (left.length === 0) return { repo, result: "applied", sections, changed: stop.writes };
      const error = left
        .map((s) => `${s.section}: ${s.status}${s.error ? ` (${s.error})` : ""}`)
        .join("; ");
      log("WARNING", "settings rollout incomplete", { repo, tag, detail: error });
      return { repo, result: "incomplete", sections, error, ...limitedFlag(stop.limited) };
    } catch (err) {
      // A refusal the sections don't treat as "needs admin" (e.g. 422) lands here.
      const error = err instanceof Error ? err.message : String(err);
      const limited = stop.limited === true || limitedError(err);
      log("ERROR", "settings rollout failed", { repo, tag, error, limited });
      return { repo, result: "failed", error, ...limitedFlag(limited) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One Needs-you ticket per project for its unfinished repos, with the `apply` commands. The
   * title carries no tag: while one is open, a redelivery or a later release adds no second
   * (adversarial review). Returns each repo's ticket key (the open one's, when skipped).
   */
  private async needsYou(projects: Project[], tag: string, left: Unfinished[]) {
    const byProject = new Map<string, { project: Project; rows: Unfinished[] }>();
    for (const row of left) {
      const project = projectForRepo(projects, row.repo);
      if (!project) continue;
      const group = byProject.get(project.id) ?? { project, rows: [] };
      group.rows.push(row);
      byProject.set(project.id, group);
    }
    const keys = new Map<string, string>();
    for (const { project, rows } of byProject.values()) {
      try {
        const open = (await this.tracker.listTickets(project.id, { needsAttention: true })).find(
          (t) => isSettingsTicket(t.title) && !t.archived && !CLOSED.has(t.stage),
        );
        let ticket = open;
        if (!open) {
          ticket = await this.tracker.createTicket(
            project.id,
            {
              title: NEEDS_YOU_TITLE,
              type: "chore",
              body: [
                ...repoLines(tag, rows),
                "",
                `To try again, use Apply settings on [Settings → Platform files](/p/${project.id}/settings#baseline): this ticket closes once every repo above is applied.`,
                "",
                "A 403 that doesn't name GitHub's API limit means the App has no Administration permission yet: grant it (runbook `docs/runbooks/github-app.md` §8), then accept it on [your installed GitHub Apps](https://github.com/settings/installations). Or apply them with your `gh` login, as below. A rate limit is retried on its own after GitHub's reset.",
                "",
                DATA_NOTE,
              ].join("\n"),
              needsAttention: true,
              needsYouReason: systemReasonOf("todo", settingsNeedsYouNote(rows), new Date()),
            },
            "system",
          );
        } else {
          // The open ticket names every unfinished repo: add the ones it lacks (once each).
          const lines = new Set(open.body.split("\n"));
          const missing = rows.filter((r) => !lines.has(applyLine(r.repo)));
          if (missing.length > 0) {
            const body = [open.body, "", ...repoLines(tag, missing)].join("\n");
            ticket = await this.tracker.updateTicket(
              project.id,
              open.id,
              { fields: { body } },
              "system",
            );
          }
        }
        if (!ticket) continue;
        for (const r of rows) keys.set(r.repo, ticket.key);
      } catch (err) {
        log("ERROR", "settings rollout needs-you ticket not created", {
          projectId: project.id,
          error: String(err),
        });
      }
    }
    return keys;
  }
}
