import type { CodeHost, Project, RepoSettingMethod, WorkTracker } from "@andy/contracts";
import { projectForRepo } from "@andy/domain";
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
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "settings-rollout", ...fields }));
}

/**
 * At most this many repos per release, side by side, all within `ROLLOUT_DEADLINE_MS`, so the
 * webhook answers inside Cloud Run's 60 s request timeout (CPU is throttled after a response, so
 * the work can't move after it). The rest get a Needs-you ticket with the `apply` command.
 */
export const MAX_ROLLOUT_REPOS = 10;
export const ROLLOUT_DEADLINE_MS = 40_000;

export type RepoRollout =
  | { repo: string; result: "applied"; sections: SectionResult[] }
  | { repo: string; result: "incomplete"; sections: SectionResult[]; ticket: string | null }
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
    private readonly tracker: Pick<WorkTracker, "listProjects" | "createTicket">,
    private readonly deadlineMs = ROLLOUT_DEADLINE_MS,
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
    const results = await Promise.all(
      now.map((repo) =>
        this.withDeadline(repo, tag, projects, (stop) => this.applyTo(repo, config, stop)),
      ),
    );
    for (const repo of later) {
      const error = `over the ${MAX_ROLLOUT_REPOS}-repo cap for one release`;
      const ticket = await this.needsYou(projects, repo, tag, error);
      results.push({ repo, result: "over_cap", error, ticket });
    }
    log("INFO", "settings rollout done", {
      sha,
      tag,
      results: results.map((r) => ({ repo: r.repo, result: r.result })),
    });
    return results;
  }

  private async configAt(sha: string) {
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
    return parseConfig((f) => texts.get(f)!);
  }

  /**
   * Applies the sections to one repo. Refuses the source repo here too, not only in the repo
   * list, and makes no write once `stop.expired` is set (the deadline passed).
   */
  async applyTo(repo: string, base: ReturnType<typeof parseConfig>, stop = { expired: false }) {
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) {
      throw new Error("the App never writes the baseline source's settings");
    }
    const config = configFor(base, repo, BASELINE_SOURCE);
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
    projects: Project[],
    work: (stop: { expired: boolean }) => Promise<SectionResult[]>,
  ): Promise<RepoRollout> {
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
        const ticket = await this.needsYou(projects, repo, tag, error);
        return { repo, result: "timed_out", error, ticket };
      }
      const left = sections.filter((s) => s.status !== "ok");
      if (left.length === 0) return { repo, result: "applied", sections };
      const detail = left
        .map((s) => `${s.section}: ${s.status}${s.error ? ` (${s.error})` : ""}`)
        .join("; ");
      log("WARNING", "settings rollout incomplete", { repo, tag, detail });
      const ticket = await this.needsYou(projects, repo, tag, detail);
      return { repo, result: "incomplete", sections, ticket };
    } catch (err) {
      // A refusal the sections don't treat as "needs admin" (e.g. 422) lands here.
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "settings rollout failed", { repo, tag, error });
      const ticket = await this.needsYou(projects, repo, tag, error);
      return { repo, result: "failed", error, ticket };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A Needs-you ticket in the repo's project with the `apply` command; its key, or null. */
  private async needsYou(projects: Project[], repo: string, tag: string, why: string) {
    const project = projectForRepo(projects, repo);
    if (!project) return null;
    try {
      const ticket = await this.tracker.createTicket(
        project.id,
        {
          title: `Baseline settings ${tag} not applied to ${repo}`,
          type: "chore",
          body: [
            `The App couldn't apply the ${tag} baseline GitHub settings to ${repo}: ${why.slice(0, 2000)}`,
            "",
            "A 403 means the App has no Administration permission yet (runbook `docs/runbooks/github-app.md`). Or apply them with your `gh` login:",
            "",
            "```bash",
            `${BASELINE_CLI} apply ${repo}`,
            "```",
            "",
            DATA_NOTE,
          ].join("\n"),
          needsAttention: true,
        },
        "system",
      );
      return ticket.key;
    } catch (err) {
      log("ERROR", "settings rollout needs-you ticket not created", { repo, error: String(err) });
      return null;
    }
  }
}
