import type {
  BaselineDrift,
  BaselineRepoStatus,
  BaselineSettingsResult,
  CatchUpView,
  SettingsTicketView,
  UpdateFailure,
  UpdateFailureCause,
} from "@andy/contracts";
import { UPDATE_RETRY_RULES } from "@andy/domain";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Markdown } from "@/components/Markdown";
import { TicketKey } from "@/components/TicketKey";
import { Loading, QueryError } from "@/components/Status";
import { dateOnly, dateTime } from "@/lib/format";
import { showsError } from "@/lib/live";
import {
  useBaselineRecheck,
  useApplyBaselineSettings,
  useBaselineStatus,
  useOpenBaselineUpdate,
  useStartCatchUp,
} from "@/lib/baseline-queries";

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "none");

const KIND_TEXT: Record<BaselineDrift["kind"], string> = {
  missing: "Missing",
  differs: "Differs",
  lines: "Lines",
  seed: "Seed",
  record: "Record",
};

/**
 * Project settings → Platform files (AI-496): each repo's recorded baseline version, its drift from the
 * baseline at the source's main, and Open update PR (the App writes what it may; workflows and
 * agent settings get the CLI command). MCP: `baseline_status`, `open_baseline_update`.
 * AI-1408: an open "settings not applied" ticket leads, with Apply settings as the primary button;
 * each repo's card then has two labelled parts, Files and GitHub settings, each with its action.
 */
export function BaselineStatus({ projectId }: { projectId: string }) {
  const status = useBaselineStatus(projectId);
  const recheck = useBaselineRecheck(projectId);
  if (status.isPending) return <Loading />;
  if (status.data === undefined || showsError(status))
    return (
      <QueryError
        error={status.error}
        what="the platform files"
        onRetry={() => void status.refetch()}
      />
    );
  const { connected, repos, cli, catchUps, catchUpError, settingsTicket } = status.data;
  if (!connected)
    return (
      <p className="text-sm text-muted-foreground">Connect GitHub to read the platform files.</p>
    );
  if (repos.length === 0)
    return <p className="text-sm text-muted-foreground">This project has no repos.</p>;
  const onTicket = new Set(settingsTicket?.repos.map((r) => r.repo.toLowerCase()) ?? []);
  return (
    <section aria-label="Platform files" className="space-y-3">
      <SettingsNotApplied projectId={projectId} ticket={settingsTicket} repos={repos} />
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          mutation={recheck}
          pending="Checking…"
          done="Checked"
          variant="outline"
          size="sm"
        >
          Check again
        </ActionButton>
      </div>
      {repos.map((r) => (
        <RepoBaseline
          key={r.repo}
          projectId={projectId}
          status={r}
          cli={cli}
          onTicket={onTicket.has(r.repo.toLowerCase())}
        />
      ))}
      <CatchUps projectId={projectId} catchUps={catchUps} error={catchUpError} />
    </section>
  );
}

function RepoBaseline({
  projectId,
  status,
  cli,
  onTicket,
}: {
  projectId: string;
  status: BaselineRepoStatus;
  cli: string;
  /** The repo is on the open "settings not applied" ticket: its Apply settings leads the page. */
  onTicket: boolean;
}) {
  const update = useOpenBaselineUpdate(projectId);
  if (status.state === "source")
    return (
      <div className="space-y-2 rounded-md border border-border px-3 py-2 text-sm">
        <h4 className="font-medium">{status.repo}</h4>
        <p className="text-muted-foreground">The platform source repo: it keeps its own files.</p>
      </div>
    );
  if (status.state !== "read") {
    const text =
      status.state === "skipped"
        ? `Not checked: ${status.error ?? "over the repo cap"}.`
        : `Couldn't read it: ${status.error ?? "unknown error"}.`;
    return (
      <div className="rounded-md border border-border px-3 py-2 text-sm">
        <h4 className="font-medium">{status.repo}</h4>
        <p className={status.state === "error" ? "text-destructive" : "text-muted-foreground"}>
          {text}
        </p>
      </div>
    );
  }
  const { record, drift, deviations } = status;
  const forCli = drift.filter((d) => d.fixer === "cli");
  const openPr = status.openPr?.current ? status.openPr : null;
  return (
    <div className="space-y-3 rounded-md border border-border px-3 py-2 text-sm">
      <div className="space-y-0.5">
        <h4 className="font-medium">{status.repo}</h4>
        <p className="text-xs text-muted-foreground">
          Version {short(record?.version ?? null)}
          {record?.updated ? ` (${dateOnly(record.updated)})` : ""}
          {record === null ? ": no .andy/baseline.json" : ""} · platform files at main{" "}
          {short(status.latest)}
          {status.behind ? " (newer)" : ""} · checked {dateTime(status.readAt)}
        </p>
      </div>
      <section aria-label={`${status.repo} files`} className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h5 className="heading-group">Files</h5>
          {status.upToDate ? (
            <Badge variant="success">Up to date</Badge>
          ) : (
            <Badge variant="attention">
              {drift.length} {drift.length === 1 ? "file differs" : "files differ"}
            </Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Merging an update PR changes this repo's files to match the platform's. It doesn't change
          GitHub settings.
        </p>
        {status.updateFailure && !update.data && (
          <UpdateFailureNote repo={status.repo} failure={status.updateFailure} />
        )}
        {drift.length > 0 && (
          <ul
            aria-label={`${status.repo} out-of-date platform files`}
            className="divide-y divide-border"
          >
            {drift.map((d) => (
              <li key={`${d.path}:${d.kind}`} className="flex flex-wrap items-baseline gap-2 py-1">
                <Badge variant="default">{KIND_TEXT[d.kind]}</Badge>
                <code className="break-all text-xs">{d.path}</code>
                <span className="text-xs text-muted-foreground">
                  {d.note} · {d.fixer === "app" ? "update PR" : "CLI"}
                </span>
              </li>
            ))}
          </ul>
        )}
        {deviations.length > 0 && (
          <ul aria-label={`${status.repo} deviations`} className="divide-y divide-border">
            {deviations.map((d) => (
              <li key={d.path} className="flex flex-wrap items-baseline gap-2 py-1">
                <Badge variant="default">{d.state === "off" ? "Off" : "Kept local"}</Badge>
                <code className="break-all text-xs">{d.path}</code>
                {d.reason && (
                  <Markdown className="text-xs text-muted-foreground">{d.reason}</Markdown>
                )}
                {d.baselineMoved && (
                  <span className="text-xs">
                    <Badge variant="attention">Platform files changed since you kept yours</Badge>{" "}
                    {d.diffUrl && (
                      <a className="underline" href={d.diffUrl} target="_blank" rel="noreferrer">
                        See the platform files' changes
                      </a>
                    )}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {openPr && (
          <p className="text-sm">
            <a className="font-medium underline" href={openPr.url} target="_blank" rel="noreferrer">
              Review and merge PR #{openPr.number}
            </a>{" "}
            <span className="text-xs text-muted-foreground">
              The open update PR: merging it brings these files up to date.
            </span>
          </p>
        )}
        {status.appFixable > 0 && !openPr && (
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton
              mutation={update}
              variables={status.repo}
              pending="Opening…"
              done={false}
              size="sm"
              variant="outline"
              disabled={update.isSuccess}
            >
              Open update PR
            </ActionButton>
            {update.data && (
              <a
                className="text-xs underline"
                href={update.data.url}
                target="_blank"
                rel="noreferrer"
              >
                PR #{update.data.number} opened ({update.data.files.length} files)
              </a>
            )}
            {status.openPr && !update.data && (
              <a
                className="text-xs underline"
                href={status.openPr.url}
                target="_blank"
                rel="noreferrer"
              >
                PR #{status.openPr.number} is open but doesn't hold this version
              </a>
            )}
            <span className="text-xs text-muted-foreground">
              The App also opens this PR on its own after each platform files change, one at a time.
              Because the App wrote it, GitHub asks for your approval as code owner: approve it,
              then merge.
            </span>
          </div>
        )}
        {forCli.length > 0 && (
          <p className="text-xs text-muted-foreground">
            The App can't write these. With your <code>gh</code> login:{" "}
            <code className="break-all">
              {cli.replace("<repo>", status.repo).replace("<sha>", status.latest)}
            </code>
          </p>
        )}
      </section>
      <section aria-label={`${status.repo} GitHub settings`} className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h5 className="heading-group">GitHub settings</h5>
          {onTicket && <Badge variant="attention">Not applied</Badge>}
        </div>
        <p className="text-xs text-muted-foreground">
          Apply settings changes this repo's GitHub settings (ruleset, required checks, labels,
          security, Actions) to match the version it records. It runs on its own when an update PR
          merges, and never changes files.
        </p>
        {onTicket ? (
          <p className="text-xs">
            The last apply didn't finish: the reason and Apply settings are at the top of this page.
          </p>
        ) : record ? (
          <ApplySettings
            projectId={projectId}
            repo={status.repo}
            differ={drift.length}
            openPr={openPr}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            Nothing to apply yet: the repo records no platform files version. Merging its update PR
            records one.
          </p>
        )}
      </section>
    </div>
  );
}

const FAILURE_CAUSE_TEXT: Record<UpdateFailureCause, string> = {
  rate_limit: "GitHub's API limit for the App",
  red_main: "the default branch is red",
  other: "another error",
};

function retryText({ cause, retryAt, retried }: UpdateFailure): string {
  if (retried) return "The one retry failed too. The App won't retry it again.";
  if (retryAt) {
    // A retry that ended paused or ran on the other API instance leaves this time behind.
    return Date.parse(retryAt) > Date.now()
      ? `The App tries again ${dateTime(retryAt)}.`
      : `A retry was due ${dateTime(retryAt)}. This update PR still hasn't opened.`;
  }
  if (!UPDATE_RETRY_RULES[cause].retry) return "The App doesn't retry this kind of error.";
  return "A retry couldn't be queued, so the App won't retry it.";
}

/** AI-1561: why the automatic update PR couldn't open. `error` is GitHub's text: plain text only. */
function UpdateFailureNote({ repo, failure }: { repo: string; failure: UpdateFailure }) {
  return (
    <div
      role="group"
      aria-label={`${repo} update PR failure`}
      className="space-y-1 rounded-md border border-attention/60 bg-attention/10 px-3 py-2 text-xs"
    >
      <p className="font-medium">
        The automatic update PR couldn't open: {FAILURE_CAUSE_TEXT[failure.cause]}.
      </p>
      <p className="break-words text-muted-foreground">{failure.error}</p>
      <p>{retryText(failure)}</p>
    </div>
  );
}

const APPLY_TEXT = {
  applied: "Settings applied",
  incomplete: "Some settings weren't applied",
  failed: "Not applied",
  timed_out: "Not applied in time",
} as const;

/** The "settings not applied" ticket's title, as the API writes it. */
const SETTINGS_TICKET_TITLE = "Platform GitHub settings not applied";

/**
 * AI-1408: the open "settings not applied" Needs-you ticket, first on the page: each repo it names
 * with Apply settings as the primary button and the last reason. Its ticket link opens the page
 * here. It stays after an apply clears the ticket, so the result is still read where Andy pressed.
 */
function SettingsNotApplied({
  projectId,
  ticket,
  repos,
}: {
  projectId: string;
  ticket: SettingsTicketView | null;
  repos: BaselineRepoStatus[];
}) {
  const apply = useApplyBaselineSettings(projectId);
  const out = apply.data;
  if (!ticket && !out) return null;
  const read = (repo: string) =>
    repos.find(
      (r): r is Extract<BaselineRepoStatus, { state: "read" }> =>
        r.state === "read" && r.repo.toLowerCase() === repo.toLowerCase(),
    );
  const outRepo = out ? read(out.repo) : undefined;
  return (
    <section
      aria-label="GitHub settings not applied"
      className="space-y-2 rounded-md border border-attention/60 bg-attention/10 px-3 py-2 text-sm"
    >
      <h4 className="font-medium">
        {ticket ? "GitHub settings not applied" : "GitHub settings applied"}
      </h4>
      {ticket && (
        <>
          <p className="text-xs">
            The App couldn't apply the platform's GitHub settings to{" "}
            {ticket.repos.length === 1 ? "this repo" : "these repos"}. Press Apply settings to try
            again; it changes GitHub settings only, never files.{" "}
            <TicketKey ticketKey={ticket.key} projectId={projectId} title={SETTINGS_TICKET_TITLE} />{" "}
            closes once every repo is applied.
          </p>
          <ul aria-label="Repos with settings not applied" className="divide-y divide-border">
            {ticket.repos.map((r, i) => (
              <li key={r.repo} className="space-y-1 py-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{r.repo}</span>
                  <ActionButton
                    mutation={apply}
                    variables={r.repo}
                    pending="Applying…"
                    done={false}
                    size="sm"
                    variant={i === 0 ? "default" : "outline"}
                  >
                    Apply settings
                  </ActionButton>
                </div>
                <p className="break-words text-xs text-muted-foreground">
                  {r.reason ?? "No reason recorded."}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
      {out && (
        <ApplyResult
          projectId={projectId}
          out={out}
          differ={outRepo?.drift.length ?? 0}
          openPr={outRepo?.openPr?.current ? outRepo.openPr : null}
        />
      )}
    </section>
  );
}

/**
 * Apply settings (AI-694): the App applies the platform GitHub settings (ruleset and required
 * checks included) for the version this repo records. The same apply runs when an update PR
 * merges; this retries one that couldn't finish, and clears its Needs-you ticket.
 */
function ApplySettings({
  projectId,
  repo,
  differ,
  openPr,
}: {
  projectId: string;
  repo: string;
  differ: number;
  /** The open update PR for the latest version (merging it clears the drift), or null. */
  openPr: { number: number; url: string } | null;
}) {
  const apply = useApplyBaselineSettings(projectId);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          mutation={apply}
          variables={repo}
          pending="Applying…"
          done={false}
          size="sm"
          variant="outline"
        >
          Apply settings
        </ActionButton>
      </div>
      {apply.data && (
        <ApplyResult projectId={projectId} out={apply.data} differ={differ} openPr={openPr} />
      )}
    </div>
  );
}

/**
 * AI-705: what Apply settings did: what it wrote, the required checks now, the ticket it closed,
 * and that files are the update PR's job, so a card whose file list doesn't change doesn't look
 * like nothing happened.
 */
function ApplyResult({
  projectId,
  out,
  differ,
  openPr,
}: {
  projectId: string;
  out: BaselineSettingsResult;
  differ: number;
  openPr: { number: number; url: string } | null;
}) {
  return (
    <div
      role="status"
      aria-label={`${out.repo} Apply settings result`}
      className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
    >
      <p className={out.result === "applied" ? "font-medium" : "font-medium text-destructive"}>
        {out.repo}: {APPLY_TEXT[out.result]}
        {out.error ? `: ${out.error}` : ""}
        {out.result === "applied" && out.changed.length === 0
          ? ": they already matched, nothing changed."
          : out.result === "applied"
            ? `: ${out.changed.join(", ")}.`
            : ""}
      </p>
      {out.requiredChecks && (
        <p>
          Required checks now:{" "}
          {out.requiredChecks.length === 0
            ? "none"
            : out.requiredChecks.map((c, i) => (
                <span key={c}>
                  {i > 0 && ", "}
                  <code>{c}</code>
                </span>
              ))}
        </p>
      )}
      {out.closedTicket && (
        <p>
          Closed{" "}
          <TicketKey
            ticketKey={out.closedTicket}
            projectId={projectId}
            title={SETTINGS_TICKET_TITLE}
          />
          .
        </p>
      )}
      {out.ticket && (
        <p>
          The reason is on <TicketKey ticketKey={out.ticket} projectId={projectId} />.
        </p>
      )}
      {differ > 0 && (
        <p className="text-muted-foreground">
          {differ} {differ === 1 ? "file still differs" : "files still differ"}: settings don't
          change files.{" "}
          {openPr ? (
            <>
              Merge{" "}
              <a className="underline" href={openPr.url} target="_blank" rel="noreferrer">
                PR #{openPr.number}
              </a>{" "}
              to bring them up to date.
            </>
          ) : (
            "Use Open update PR in this repo's Files part."
          )}
        </p>
      )}
    </div>
  );
}

const CATCH_UP_TEXT: Record<CatchUpView["status"], string> = {
  ticketed: "Ticketed",
  pending: "Pending",
  done: "Done",
  not_applicable: "Not needed",
  unknown: "Unknown",
  skipped: "Skipped",
};

const CATCH_UP_BADGE: Record<CatchUpView["status"], "success" | "attention" | "default"> = {
  ticketed: "default",
  pending: "attention",
  done: "success",
  not_applicable: "default",
  unknown: "attention",
  skipped: "default",
};

/**
 * Platform manual updates (AI-522): changes the update PR can't copy, each with its ticket in this
 * project (opened on its own when auto manual updates are on) or Start manual update. MCP: `baseline_status`
 * (`catchUps`), `start_catch_up`.
 */
function CatchUps({
  projectId,
  catchUps,
  error,
}: {
  projectId: string;
  catchUps: CatchUpView[];
  error: string | null;
}) {
  if (catchUps.length === 0 && !error) return null;
  return (
    <div className="space-y-2 rounded-md border border-border px-3 py-2 text-sm">
      <h4 className="font-medium">Platform manual updates</h4>
      <p className="text-xs text-muted-foreground">
        Platform changes this project's repos adapt to by hand. Each gets one ticket in Up next.
      </p>
      {error && <p className="text-xs text-destructive">Couldn't read them: {error}</p>}
      {catchUps.length > 0 && (
        <ul aria-label="Platform manual updates" className="divide-y divide-border">
          {catchUps.map((c) => (
            <CatchUpRow key={c.id} projectId={projectId} catchUp={c} />
          ))}
        </ul>
      )}
    </div>
  );
}

function CatchUpRow({ projectId, catchUp: c }: { projectId: string; catchUp: CatchUpView }) {
  const start = useStartCatchUp(projectId);
  return (
    <li className="space-y-1 py-1">
      <div className="flex flex-wrap items-baseline gap-2">
        <Badge variant={CATCH_UP_BADGE[c.status]}>{CATCH_UP_TEXT[c.status]}</Badge>
        <span>{c.title}</span>
        <span className="text-xs text-muted-foreground">from {c.source}</span>
        {c.ticketKey && (
          <Link
            to="/p/$projectId/t/$ticketRef"
            params={{ projectId, ticketRef: c.ticketKey }}
            className="text-xs font-medium underline underline-offset-2"
          >
            {c.ticketKey}
          </Link>
        )}
      </div>
      {c.note && <p className="text-xs text-muted-foreground">{c.note}</p>}
      {c.canStart && (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            mutation={start}
            variables={c.id}
            pending="Opening…"
            done={false}
            size="sm"
            variant="outline"
            disabled={start.isSuccess}
          >
            Start manual update
          </ActionButton>
          {start.data?.ticketKey && (
            <span role="status" className="text-xs text-muted-foreground">
              Opened {start.data.ticketKey}
            </span>
          )}
        </div>
      )}
    </li>
  );
}
