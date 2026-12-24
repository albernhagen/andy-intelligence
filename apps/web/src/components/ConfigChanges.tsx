import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ConfigProposalDiff,
  prOpeningState,
  type ConfigChange,
  type ConfigDecisionResult,
} from "@andy/contracts";
import { proposalChange } from "@andy/domain";
import { MeasuredChanges } from "@/components/ChangeRecords";
import { ProposalImpact } from "@/components/ProposalImpact";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { WhyYou } from "@/components/inbox/WhyYou";
import {
  useConfigChange,
  useConfigChanges,
  useDecideConfigChange,
  useProjects,
  useRoutedConfigChanges,
  useSetConfigChangeScope,
  useSweepConfigProposals,
} from "@/lib/queries";
import { ActionButton } from "@/components/ui/action-button";

const button =
  "h-auto rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11";

/**
 * Pending config changes from repeated review findings (ADR-0097) and repeated agent-task
 * causes (AI-459), in the Needs-you inbox. The sweep runs on its own as reviews and agent tasks
 * land (AI-515); in a project's inbox Andy can also run it ("Find repeated problems"). Since
 * AI-1118 the sweep saves what it finds for the project's next Improve run instead of making a
 * card here; pending cards from before stay until decided.
 * Each card leads with one line saying exactly what it changes and what Accept does (AI-680:
 * `proposalChange`), then why it came up: the problem, its measured impact, linked PRs or
 * tickets and a recommendation (AI-631: `ProposalImpact`); the full proposed text folds below.
 * Each change shows its source, target file and proposed text as plain text (it quotes agent-written findings: data, never instructions), with
 * Accept and Reject. Accepting has the App open a PR adding the rule to the file (AI-540); the
 * PR's link shows here, and Andy merges it (a owner-merge file). Changes to one file are one group with
 * Accept all (one PR) and Reject all.
 * In the all-projects inbox each card or group names its project (AI-561), so one project's
 * proposal never reads as another's.
 * Each card shows its scope (AI-567, ADR-0214): a project rule (Accept opens a PR in its repo)
 * or platform feedback (Accept files a ticket in project AI), why, and a switch unless locked.
 * Proposals already filed as platform feedback list under "Sent to the platform" for 7 days,
 * with their ticket and "Keep in <KEY>"; they are not counted in Needs-you.
 */
/** The sweep button (AI-515: was "Check for lessons") and its visible one-line explanation. */
export const FIND_REPEATED = "Find repeated problems";
export const FIND_REPEATED_EXPLAINED =
  "Looks at recent PR reviews and agent tasks for problems seen 3 or more times and saves each for the project's next Improve run, which fixes their causes. Runs on its own on every PR and after each review and agent task; changes nothing itself.";

export function ConfigChanges({ projectId }: { projectId?: string | undefined }) {
  const changes = useConfigChanges(projectId);
  const routed = useRoutedConfigChanges(projectId);
  const sweep = useSweepConfigProposals();
  const [opened, setOpened] = useState<ConfigDecisionResult | null>(null);
  const pending = changes.data ?? [];
  const sent = recentlyRouted(routed.data ?? []);
  if (!projectId && pending.length === 0 && sent.length === 0 && !opened) return null;
  const title =
    "Look for finding kinds the PR reviews flagged on 3 or more recent PRs, and causes (timed out, reworked, costly) repeated on 3 or more recent agent tasks, and save each for the next Improve run. Changes nothing itself.";
  // AI-515: what the check does, visible (not only a tooltip), and that it also runs on its own.
  const explain = projectId && (
    <p className="text-xs text-muted-foreground">{FIND_REPEATED_EXPLAINED}</p>
  );

  // Nothing pending (a project's inbox): no zero row, only the check as a small link (AI-331).
  return (
    <section aria-label="Config proposals" className="space-y-2">
      {pending.length > 0 ? (
        <h3 className="heading-section">
          Config proposals{" "}
          <span className="text-muted-foreground tabular-nums">{pending.length}</span>
          {projectId && (
            <ActionButton
              mutation={sweep}
              variables={projectId}
              pending="Looking…"
              done={false}
              showError={false}
              variant="outline"
              size="sm"
              className={`${button} ml-3`}
              title={title}
            >
              {FIND_REPEATED}
            </ActionButton>
          )}
        </h3>
      ) : (
        projectId && (
          // The sweep's result and error show on their own lines below.
          <ActionButton
            mutation={sweep}
            variables={projectId}
            pending="Looking…"
            done={false}
            showError={false}
            variant="ghost"
            className="h-auto px-0 text-xs font-normal text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50 max-sm:min-h-11"
            title={title}
          >
            {FIND_REPEATED}
          </ActionButton>
        )
      )}
      {explain}
      {sweep.data && <p className="text-xs text-muted-foreground">{sweepText(sweep.data)}</p>}
      {sweep.error && <QueryError error={sweep.error} />}
      {changes.error && (
        <QueryError
          error={changes.error}
          what="the config proposals"
          onRetry={() => void changes.refetch()}
        />
      )}
      {opened && <OpenedPullRequest result={opened} />}
      {groupByFile(pending).map((group) =>
        group.changes.length === 1 && group.changes[0] ? (
          <ConfigChangeCard
            key={group.key}
            change={group.changes[0]}
            onDecided={setOpened}
            showProject={!projectId}
          />
        ) : (
          <ConfigChangeGroup
            key={group.key}
            group={group}
            onDecided={setOpened}
            showProject={!projectId}
          />
        ),
      )}
      {sent.length > 0 && <SentToPlatform changes={sent} showProject={!projectId} />}
      {/* AI-941: accepted proposals whose PR merged, and whether they helped. */}
      {projectId && <MeasuredChanges projectId={projectId} />}
    </section>
  );
}

/** The platform's own project, where platform feedback is filed (AI-567). */
const PLATFORM_PROJECT_ID = "ai";

/** Routed changes decided in the last 7 days (AI-567). */
export const SENT_DAYS = 7;
function recentlyRouted(changes: readonly ConfigChange[]): ConfigChange[] {
  const since = Date.now() - SENT_DAYS * 86_400_000;
  return changes.filter((c) => c.decidedAt !== null && Date.parse(c.decidedAt) >= since);
}

/** The proposal's heading without `## `: "Review lesson: missing-test". */
function lessonTitle(change: ConfigChange): string {
  const diff = ConfigProposalDiff.safeParse(change.diff);
  if (!diff.success) return change.entityId;
  const first = diff.data.proposedText.split("\n", 1)[0] ?? "";
  return first.replace(/^#+\s*/, "").trim() || diff.data.kind;
}

/** AI-567: proposals filed as platform-feedback tickets, each with Keep in its project. */
function SentToPlatform({
  changes,
  showProject,
}: {
  changes: ConfigChange[];
  showProject: boolean;
}) {
  return (
    <section aria-label="Sent to the platform" className="space-y-1 pt-2">
      <h4 className="heading-group">
        Sent to the platform{" "}
        <span className="font-normal">
          (last {SENT_DAYS} days; filed as tickets in project AI, nothing changed in the project)
        </span>
      </h4>
      <ul className="space-y-1">
        {changes.map((c) => (
          <SentRow key={c.id} change={c} showProject={showProject} />
        ))}
      </ul>
    </section>
  );
}

function SentRow({ change, showProject }: { change: ConfigChange; showProject: boolean }) {
  const setScope = useSetConfigChangeScope();
  const key = useProjects().data?.find((p) => p.id === change.projectId)?.key;
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      {showProject && <ProjectBadge projectId={change.projectId} />}
      <span>{lessonTitle(change)}</span>
      {change.platformTicket ? (
        <TicketKey ticketKey={change.platformTicket.key} projectId={PLATFORM_PROJECT_ID} />
      ) : (
        <span className="text-xs text-muted-foreground">ticket not linked</span>
      )}
      {!change.scopeLocked && (
        <ActionButton
          mutation={setScope}
          variables={{ id: change.id, scope: "project" }}
          pending="Moving…"
          done={false}
          variant="outline"
          size="sm"
          className={button}
          title="Reopen it as this project's own rule; the platform ticket gets a comment"
        >
          Keep in {key ?? "project"}
        </ActionButton>
      )}
    </li>
  );
}

function sweepText(s: {
  throttled: boolean;
  findingsRead: number;
  tasksRead: number;
  created: string[];
  alreadyPending: string[];
  heldByCap: number;
  failed: number;
}): string {
  if (s.throttled) return "Checked under a minute ago; try again shortly.";
  const held = s.heldByCap > 0 ? `, ${s.heldByCap} held (10 waiting at most)` : "";
  const failed = s.failed > 0 ? `, ${s.failed} not saved (tried again on the next event)` : "";
  return `${s.findingsRead} findings and ${s.tasksRead} agent tasks read: ${s.created.length} new for the next Improve run, ${s.alreadyPending.length} already waiting${held}${failed}.`;
}

/**
 * Pending changes by project, target file and scope (AI-567: one accept covers one scope), in
 * first-seen (newest) order (AI-540).
 */
export function groupByFile(
  changes: readonly ConfigChange[],
): { key: string; file: string; scope: ConfigChange["scope"]; changes: ConfigChange[] }[] {
  const groups = new Map<
    string,
    { key: string; file: string; scope: ConfigChange["scope"]; changes: ConfigChange[] }
  >();
  for (const change of changes) {
    const key = `${change.projectId ?? ""}:${change.entityId}:${change.scope}`;
    const group = groups.get(key) ?? {
      key,
      file: change.entityId,
      scope: change.scope,
      changes: [],
    };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()];
}

type OnDecided = (result: ConfigDecisionResult | null) => void;

/** The PR the last accept opened (AI-540), or that its rules were already in the file. */
function OpenedPullRequest({ result }: { result: ConfigDecisionResult }) {
  const first = result.changes[0];
  if (result.queued && first) return <OpeningPullRequest id={first.id} result={result} />;
  const pr = result.pullRequest;
  const file = result.changes[0]?.entityId ?? "the file";
  const filed = result.changes.flatMap((c) => (c.platformTicket ? [c.platformTicket.key] : []));
  if (!pr && filed.length > 0) {
    // AI-567: platform feedback is filed as tickets in project AI, not a PR.
    return (
      <p role="status" className="rounded-md border border-border bg-muted p-2 text-sm">
        Filed as platform feedback:{" "}
        {filed.map((k, i) => (
          <span key={k}>
            {i > 0 && ", "}
            <TicketKey ticketKey={k} projectId={PLATFORM_PROJECT_ID} />
          </span>
        ))}
        . Nothing changed in the project.
        {result.failed.length > 0 &&
          ` ${result.failed.length} couldn't be filed and stay${result.failed.length === 1 ? "s" : ""} pending; accept again to retry.`}
      </p>
    );
  }
  if (!pr) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Accepted: {file} already has {result.changes.length === 1 ? "this rule" : "these rules"}, so
        no PR was needed.
      </p>
    );
  }
  // AI-1043: an accept links a rule an open PR already adds to that PR instead of opening one, so
  // the line names each PR and how many rules it adds, not "Opened".
  const prs = rulesByPr(result.changes, pr);
  return (
    <p role="status" className="rounded-md border border-border bg-muted p-2 text-sm">
      {prs.map(({ pr: p, count }, i) => (
        <span key={p.number}>
          {i > 0 && "; "}
          <a
            href={p.url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium underline underline-offset-2"
          >
            PR #{p.number}
          </a>{" "}
          adds {count === 1 ? "the rule" : `${count} rules`} to {file}
        </span>
      ))}
      . Review and merge {prs.length === 1 ? "it" : "them"} on GitHub: {file} is an owner-merge
      file, so it never merges on its own.
      {result.failed.length > 0 && ` ${failedText(result.failed.length)}`}
    </p>
  );
}

type PrLink = NonNullable<ConfigDecisionResult["pullRequest"]>;

/** Each PR the accepted changes link to, with how many of them it adds (AI-1043). */
function rulesByPr(
  changes: ConfigDecisionResult["changes"],
  fallback: PrLink,
): { pr: PrLink; count: number }[] {
  const byNumber = new Map<number, { pr: PrLink; count: number }>();
  for (const change of changes) {
    const pr = change.pullRequest ?? fallback;
    const entry = byNumber.get(pr.number) ?? { pr, count: 0 };
    entry.count += 1;
    byNumber.set(pr.number, entry);
  }
  if (byNumber.size === 0) byNumber.set(fallback.number, { pr: fallback, count: 1 });
  return [...byNumber.values()];
}

/**
 * AI-897: an accept whose PR opens in the background. Says so, then shows the PR once its first
 * change is accepted, or why it failed (the card keeps Retry).
 */
function OpeningPullRequest({ id, result }: { id: string; result: ConfigDecisionResult }) {
  const read = useConfigChange(id);
  const change = read.data;
  if (read.error) {
    return (
      <QueryError
        error={read.error}
        what="the accepted config change"
        onRetry={() => void read.refetch()}
      />
    );
  }
  if (change?.status === "accepted") {
    const accepted = result.changes.map((c) => ({ ...c, status: change.status }));
    return (
      <OpenedPullRequest
        result={{ changes: accepted, pullRequest: change.pullRequest, failed: [] }}
      />
    );
  }
  if (change && prOpeningState(change, new Date()) === "failed") {
    return (
      <p role="alert" className="text-sm text-destructive">
        {prFailedText(change)} Retry from its card.
      </p>
    );
  }
  return (
    <p role="status" className="text-xs text-muted-foreground">
      Opening PR adding{" "}
      {result.changes.length === 1 ? "the rule" : `${result.changes.length} rules`} to{" "}
      {fileOf(result)}…
    </p>
  );
}

const fileOf = (result: ConfigDecisionResult) => result.changes[0]?.entityId ?? "the file";

/** Why a background accept's PR didn't open (AI-897). */
function prFailedText(change: ConfigChange): string {
  const why = change.prOpening?.error ?? "it didn't open within 10 minutes";
  return `Couldn't open the PR: ${why}.`;
}

/** AI-897: the card's PR state while its accept runs in the background, or why it failed. */
function PrOpeningLine({ change, onDecided }: { change: ConfigChange; onDecided: OnDecided }) {
  const state = prOpeningState(change, new Date());
  const decide = useDecideConfigChange();
  if (state === "opening") {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Opening PR…
      </p>
    );
  }
  if (state !== "failed") return null;
  const ids = change.prOpening?.ids ?? [change.id];
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-destructive">{prFailedText(change)}</span>
      <ActionButton
        mutation={decide}
        variables={{ ids, decision: "accept" }}
        pending="Retrying…"
        done={false}
        onDone={onDecided}
        variant="outline"
        size="sm"
        className={button}
      >
        Retry
      </ActionButton>
    </div>
  );
}

/** AI-540: proposals whose mark failed after the PR opened: their rules are already in it. */
function failedText(n: number): string {
  return n === 1
    ? "1 proposal couldn't be marked accepted and stays pending; its rule is in this PR, so reject it rather than accept it again."
    : `${n} proposals couldn't be marked accepted and stay pending; their rules are in this PR, so reject them rather than accept them again.`;
}

function DecideButtons({
  ids,
  all,
  onDecided,
  opening = false,
}: {
  ids: string[];
  all: boolean;
  onDecided: OnDecided;
  /** AI-897: a PR is opening for one of them: neither decision is taken until it ends. */
  opening?: boolean;
}) {
  const decide = useDecideConfigChange();
  return (
    <div className="flex items-center gap-2">
      {(["accept", "reject"] as const).map((decision) => (
        <ActionButton
          key={decision}
          mutation={decide}
          variables={{ ids, decision }}
          pending={decision === "accept" ? "Accepting…" : "Rejecting…"}
          done={false}
          onDone={(result) => onDecided(decision === "accept" ? result : null)}
          variant="outline"
          size="sm"
          className={button}
          data-nav-choice
          disabled={opening}
        >
          {decision === "accept" ? "Accept" : "Reject"}
          {all ? " all" : ""}
        </ActionButton>
      ))}
    </div>
  );
}

/** The project a change belongs to, as a link to that project's inbox (AI-561). */
function ProjectBadge({ projectId }: { projectId: string | null }) {
  const project = useProjects().data?.find((p) => p.id === projectId);
  if (!projectId) return null;
  return (
    <Link
      to="/p/$projectId/inbox"
      params={{ projectId }}
      className="mr-2 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground hover:underline"
      title={project ? `Project ${project.name}` : undefined}
    >
      {project?.key ?? projectId}
    </Link>
  );
}

/** Several changes to one file (AI-540): one card, Accept all opens one PR. */
function ConfigChangeGroup({
  group,
  onDecided,
  showProject,
}: {
  group: { file: string; scope: ConfigChange["scope"]; changes: ConfigChange[] };
  onDecided: OnDecided;
  showProject: boolean;
}) {
  const platform = group.scope === "platform";
  return (
    <section
      aria-label={`Config changes for ${group.file}${platform ? " (platform feedback)" : ""}`}
      className="space-y-2 rounded-md border border-border p-3 text-sm"
    >
      <p className="font-medium">
        {showProject && <ProjectBadge projectId={group.changes[0]?.projectId ?? null} />}
        {group.file}{" "}
        <span className="font-normal text-muted-foreground">
          {platform
            ? `${group.changes.length} platform feedback proposals. Accept all files a ticket in project AI for each.`
            : `${group.changes.length} proposed rules. Accept all opens one PR adding every rule.`}
        </span>
      </p>
      <DecideButtons
        ids={group.changes.map((c) => c.id)}
        all
        onDecided={onDecided}
        opening={group.changes.some((c) => prOpeningState(c, new Date()) === "opening")}
      />
      {group.changes.map((c) => (
        <ConfigChangeCard key={c.id} change={c} onDecided={onDecided} />
      ))}
    </section>
  );
}

function ConfigChangeCard({
  change,
  onDecided,
  showProject = false,
}: {
  change: ConfigChange;
  onDecided: OnDecided;
  showProject?: boolean;
}) {
  const diff = ConfigProposalDiff.safeParse(change.diff);
  const repo = useProjects().data?.find((p) => p.id === change.projectId)?.repos[0] ?? null;
  const label = `Config change for ${change.entityId}`;
  return (
    <article
      aria-label={label}
      // AI-544: an inbox stop for j / k; 1 focuses Accept, 2 Reject.
      tabIndex={0}
      data-nav-item
      className="space-y-2 rounded-md border border-border p-3 text-sm focus-visible:outline-2 focus-visible:outline-ring"
    >
      <p className="font-medium">
        {showProject && <ProjectBadge projectId={change.projectId} />}
        {change.entityId}
        {diff.success && (
          <span className="ml-2 rounded border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
            {diff.data.source === "agent_tasks" ? "From agent tasks" : "From review findings"}
          </span>
        )}
        {/* AI-631: the impact block states the problem; older proposals keep their reason. */}
        {!(diff.success && diff.data.impact) && (
          <span className="ml-2 font-normal text-muted-foreground">{change.reason}</span>
        )}
      </p>
      {/* AI-680: first, exactly what changes and what Accept does. */}
      {diff.success && (
        <p className="text-sm" data-testid="proposal-change">
          {proposalChange(diff.data, change.scope, repo)}
        </p>
      )}
      {diff.success && <ProposalImpact diff={diff.data} projectId={change.projectId} />}
      {/* AI-721: why Autopilot left it for Andy, or that it decides it on its next pass. */}
      {change.projectId && (
        <WhyYou projectId={change.projectId} item={{ type: "config_change", change }} />
      )}
      <ScopeLine change={change} />
      {diff.success && (
        <>
          {/* Plain text, never Markdown: finding examples quote agent-written text. */}
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">
              Full proposed text for {diff.data.file}
            </summary>
            <pre className="mt-1 whitespace-pre-wrap rounded bg-muted p-2 text-xs">
              {diff.data.proposedText}
            </pre>
          </details>
        </>
      )}
      <PrOpeningLine change={change} onDecided={onDecided} />
      <DecideButtons
        ids={[change.id]}
        all={false}
        onDecided={onDecided}
        opening={prOpeningState(change, new Date()) === "opening"}
      />
    </article>
  );
}

/**
 * AI-567: the card's scope, why, and the switch. "Send to platform" files the ticket now;
 * "Keep in <KEY>" makes it a project rule again. Locked scopes show no switch.
 */
function ScopeLine({ change }: { change: ConfigChange }) {
  const setScope = useSetConfigChangeScope();
  const key = useProjects().data?.find((p) => p.id === change.projectId)?.key ?? "project";
  const platform = change.scope === "platform";
  // The platform project's own rules have no other scope: no line.
  if (change.projectId === PLATFORM_PROJECT_ID || (change.scopeLocked && !platform)) return null;
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span
        className={`rounded px-1.5 py-0.5 font-medium ${platform ? "bg-primary/10 text-foreground" : "bg-muted text-foreground"}`}
      >
        {platform ? "Platform feedback" : "Project rule"}
      </span>
      {change.scopeReason && <span>{change.scopeReason}</span>}
      {!change.scopeLocked && (
        <ActionButton
          mutation={setScope}
          variables={{ id: change.id, scope: platform ? "project" : "platform" }}
          pending="Moving…"
          done={false}
          variant="outline"
          size="sm"
          className={button}
          title={
            platform
              ? `Make it ${key}'s own rule: Accept then opens a PR in its repo`
              : "File it now as a ticket in project AI instead; nothing changes in the project"
          }
        >
          {platform ? `Keep in ${key}` : "Send to platform"}
        </ActionButton>
      )}
    </p>
  );
}
