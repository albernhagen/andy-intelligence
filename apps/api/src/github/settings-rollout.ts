import type {
  BaselineConfigStore,
  CodeHost,
  Project,
  RepoSettingMethod,
  WorkTracker,
} from "@andy/contracts";
import {
  projectForRepo,
  resolveBaseline,
  systemReasonOf,
  type BaselineManifestView,
} from "@andy/domain";
import { BASELINE_CLI } from "../../../../platform/baseline/files.mjs";
import {
  applySections,
  CONFIG_FILES,
  configFor,
  parseConfig,
  SECTIONS,
  type Gh,
  type SectionResult,
} from "../../../../platform/baseline/github.mjs";
import { BASELINE_SOURCE, DATA_NOTE } from "./registration";

/**
 * Baseline settings rollout (AI-429, ADR-0173). When the App creates a baseline CLI release tag
 * (AI-416), the control plane applies the GitHub settings from that commit
 * (`platform/baseline/github/*.json`) to every registered project repo with the App's identity,
 * the same sections `apply` writes with Andy's login. The source repo keeps its own settings
 * (Andy's `apply`): the App never edits the rules that guard its own merges and tags.
 *
 * AI-585: each repo gets its project's baseline config (ADR-0217) through `resolveBaseline`:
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

/** No tag in it: one open ticket per project, whatever the release (see `needsYou`). */
export const NEEDS_YOU_TITLE = "Baseline GitHub settings not applied";
const CLOSED = new Set(["done", "cancelled"]);

type Unfinished = { repo: string; error: string };

const applyLine = (repo: string) => `${BASELINE_CLI} apply ${repo}`;

/** What a Needs-you ticket says about these repos: why each failed, then its `apply` command. */
function repoLines(tag: string, rows: Unfinished[]): string[] {
  return [
    `The App couldn't apply the ${tag} baseline GitHub settings:`,
    "",
    ...rows.map((r) => `- ${r.repo}: ${r.error.slice(0, 500)}`),
    "",
    "```bash",
    ...rows.map((r) => applyLine(r.repo)),
    "```",
  ];
}
type Outcome =
  | { repo: string; result: "applied"; sections: SectionResult[] }
  | { repo: string; result: "incomplete"; sections: SectionResult[]; error: string }
  | { repo: string; result: "failed" | "timed_out" | "over_cap"; error: string };

export type RepoRollout =
  | { repo: string; result: "applied"; sections: SectionResult[] }
  | {
      repo: string;
      result: "incomplete";
      sections: SectionResult[];
      error: string;
      ticket: string | null;
    }
  | {
      repo: string;
      result: "failed" | "timed_out" | "over_cap";
      error: string;
      ticket: string | null;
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

export class SettingsRollout {
  constructor(
    private readonly codeHost: Pick<CodeHost, "readFile" | "readRepoSetting" | "writeRepoSetting">,
    private readonly tracker: Pick<
      WorkTracker,
      "listProjects" | "listTickets" | "createTicket" | "updateTicket"
    >,
    private readonly deadlineMs = ROLLOUT_DEADLINE_MS,
    /** AI-585: the projects' baseline configs; null: every repo gets the full baseline. */
    private readonly configs: Pick<BaselineConfigStore, "get"> | null = null,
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
    const left = outcomes.flatMap((o) => (o.result === "applied" ? [] : [o]));
    const tickets = await this.needsYou(projects, tag, left);
    const results = outcomes.map((o): RepoRollout =>
      o.result === "applied" ? o : { ...o, ticket: tickets.get(o.repo) ?? null },
    );
    log("INFO", "settings rollout done", {
      sha,
      tag,
      results: results.map((r) => ({ repo: r.repo, result: r.result })),
    });
    return results;
  }

  /** The settings config at source commit `sha` (a full or abbreviated sha, or a branch). */
  async configAt(sha: string) {
    const texts = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const text = await this.codeHost.readFile(
        BASELINE_SOURCE,
        `platform/baseline/github/${f}`,
        sha,
      );
      if (text === null) throw new Error(`${BASELINE_SOURCE}@${sha.slice(0, 7)} has no ${f}`);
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
    if (!sha) throw new Error("no source commit to resolve the baseline config against");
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
  async applyTo(repo: string, base: ReturnType<typeof parseConfig>, stop = { expired: false }) {
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) {
      throw new Error("the App never writes the baseline source's settings");
    }
    const config = configFor(base, repo, BASELINE_SOURCE, {
      project: await this.projectBaseline(repo, base),
    });
    const prefix = `repos/${repo}`;
    const gh: Gh = async (method, path, body) => {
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
      return res;
    };
    return applySections(
      gh,
      repo,
      config,
      SECTIONS.map((s) => s.name),
    );
  }

  private async withDeadline(
    repo: string,
    tag: string,
    work: (stop: { expired: boolean }) => Promise<SectionResult[]>,
  ): Promise<Outcome> {
    const stop = { expired: false };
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
        return { repo, result: "timed_out", error };
      }
      const left = sections.filter((s) => s.status !== "ok");
      if (left.length === 0) return { repo, result: "applied", sections };
      const error = left
        .map((s) => `${s.section}: ${s.status}${s.error ? ` (${s.error})` : ""}`)
        .join("; ");
      log("WARNING", "settings rollout incomplete", { repo, tag, detail: error });
      return { repo, result: "incomplete", sections, error };
    } catch (err) {
      // A refusal the sections don't treat as "needs admin" (e.g. 422) lands here.
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "settings rollout failed", { repo, tag, error });
      return { repo, result: "failed", error };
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
          (t) => t.title === NEEDS_YOU_TITLE && !t.archived && !CLOSED.has(t.stage),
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
                "A 403 means the App has no Administration permission yet (runbook `docs/runbooks/github-app.md`). Or apply them with your `gh` login, as below.",
                "",
                DATA_NOTE,
              ].join("\n"),
              needsAttention: true,
              needsYouReason: systemReasonOf(
                "todo",
                "Repo settings couldn't be applied: the description lists each repo and the command to apply them.",
                new Date(),
              ),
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
