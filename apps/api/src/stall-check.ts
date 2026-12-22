import {
  StallActions,
  StallCheck,
  isOwnedPrBranch,
  nextQuotaReset,
  type StallStarter,
} from "@andy/domain";
import { gitHubLimit } from "./github/call-meter";
import type { Services } from "./services";

/**
 * AI-988: starts a stall's step through the paths that already start it: the build and refine
 * starts (`RunService.start`, under the per-ticket and per-project caps), and a session PR's
 * update from main (`SyncRuns.updateOwnedPr`, under its own caps). A refusal throws, so the
 * stall goes to a platform ticket instead. A PR on a build's `agent/` branch (or any branch
 * `updateOwnedPr` never updates) returns false: no step fits it, which isn't a refusal.
 */
export function stallStarter(s: Services): StallStarter {
  return {
    async start(project, ticket, step, prNumber) {
      if (step !== "sync") {
        await s.runs.start(project.id, ticket.id, step);
        return true;
      }
      const repo = project.repos[0];
      const host = s.connection ? await s.connection.codeHost() : null;
      if (!repo || !host || prNumber === null) throw new Error("GitHub isn't connected");
      const pr = await host.getPullRequest(repo, prNumber);
      if (!pr) throw new Error(`PR #${prNumber} couldn't be read`);
      if (!isOwnedPrBranch(pr.headRef)) return false;
      const started = await s.syncer.updateOwnedPr(project, ticket, pr);
      if (!started) {
        throw new Error(
          `no update from main may start on PR #${prNumber} (a draft, builds off, or its caps)`,
        );
      }
      return true;
    },
  };
}

/**
 * The hourly stall check (AI-987), built from the shared services. A dated wait is GitHub's API
 * limit for the App or the quota at its pause level: both resume agent work on their own when they
 * reset, so nothing stalls before then. Null without the stall store or the watchdog queue that
 * delivers the check. AI-988: it then acts on each due stall (`StallActions`).
 */
export function stallCheck(s: Services): StallCheck | null {
  const queue = s.deps.watchdog?.queue ?? null;
  const stalls = s.deps.stalls;
  if (!queue || !stalls) return null;
  return new StallCheck({
    tracker: s.tracker,
    runs: s.deps.runs,
    stalls,
    queue,
    now: s.now,
    actions: new StallActions({
      stalls,
      tracker: s.tracker,
      runs: s.deps.runs,
      starter: stallStarter(s),
      fixes: s.platformFixes,
      now: s.now,
    }),
    resumesAt: async () => {
      const resets = [gitHubLimit.limitedUntil()];
      const quota = await s.quota.status();
      if (quota.level === "pause") resets.push(nextQuotaReset(quota, s.now()));
      const latest = resets.filter((d): d is Date => d !== null).sort((a, b) => +b - +a)[0];
      return latest?.toISOString() ?? null;
    },
  });
}
