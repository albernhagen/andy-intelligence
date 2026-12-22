import type { BaselineDrift, BaselineRepoStatus, CatchUpView } from "@andy/contracts";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/Markdown";
import { TicketKey } from "@/components/TicketKey";
import { Loading, QueryError } from "@/components/Status";
import { errorText } from "@/lib/api";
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
  const { connected, repos, cli, catchUps, catchUpError } = status.data;
  if (!connected)
    return (
      <p className="text-sm text-muted-foreground">Connect GitHub to read the platform files.</p>
    );
  if (repos.length === 0)
    return <p className="text-sm text-muted-foreground">This project has no repos.</p>;
  return (
    <section aria-label="Platform files" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={recheck.isPending}
          onClick={() => recheck.mutate()}
        >
          {recheck.isPending ? "Checking…" : "Check again"}
        </Button>
        {recheck.error && (
          <span className="text-xs text-destructive">{errorText(recheck.error)}</span>
        )}
      </div>
      {repos.map((r) => (
        <RepoBaseline key={r.repo} projectId={projectId} status={r} cli={cli} />
      ))}
      <CatchUps projectId={projectId} catchUps={catchUps} error={catchUpError} />
    </section>
  );
}

function RepoBaseline({
  projectId,
  status,
  cli,
}: {
  projectId: string;
  status: BaselineRepoStatus;
  cli: string;
}) {
  const update = useOpenBaselineUpdate(projectId);
  if (status.state !== "read") {
    const text =
      status.state === "source"
        ? "The platform source repo: it keeps its own files."
        : status.state === "skipped"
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
  return (
    <div className="space-y-2 rounded-md border border-border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="font-medium">{status.repo}</h4>
        {status.upToDate ? (
          <Badge variant="success">Up to date</Badge>
        ) : (
          <Badge variant="attention">
            {drift.length} {drift.length === 1 ? "file differs" : "files differ"}
          </Badge>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Version {short(record?.version ?? null)}
        {record?.updated ? ` (${dateOnly(record.updated)})` : ""}
        {record === null ? ": no .andy/baseline.json" : ""} · platform files at main{" "}
        {short(status.latest)}
        {status.behind ? " (newer)" : ""} · checked {dateTime(status.readAt)}
      </p>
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
      {status.openPr?.current && !update.data && (
        <p className="text-sm">
          <a
            className="font-medium underline"
            href={status.openPr.url}
            target="_blank"
            rel="noreferrer"
          >
            Review and merge PR #{status.openPr.number}
          </a>{" "}
          <span className="text-xs text-muted-foreground">
            The open update PR: merging it brings these files up to date.
          </span>
        </p>
      )}
      {status.appFixable > 0 && !status.openPr?.current && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={update.isPending || update.isSuccess}
            onClick={() => update.mutate(status.repo)}
          >
            {update.isPending ? "Opening…" : "Open update PR"}
          </Button>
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
          {update.error && (
            <span className="text-xs text-destructive">{errorText(update.error)}</span>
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
            Because the App wrote it, GitHub asks for your approval as code owner: approve it, then
            merge.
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
      {record && (
        <ApplySettings
          projectId={projectId}
          repo={status.repo}
          differ={drift.length}
          openPr={status.openPr?.current ? status.openPr : null}
        />
      )}
    </div>
  );
}

const APPLY_TEXT = {
  applied: "Settings applied",
  incomplete: "Some settings weren't applied",
  failed: "Not applied",
  timed_out: "Not applied in time",
} as const;

/**
 * Apply settings (AI-694): the App applies the platform GitHub settings (ruleset and required
 * checks included) for the version this repo records. The same apply runs when an update PR
 * merges; this retries one that couldn't finish, and clears its Needs-you ticket. AI-705: it
 * says what it wrote, the required checks now, the ticket it closed, and that files are the
 * update PR's job, so a card whose file list doesn't change doesn't look like nothing happened.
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
  const out = apply.data;
  const prLink = openPr && (
    <a className="underline" href={openPr.url} target="_blank" rel="noreferrer">
      PR #{openPr.number}
    </a>
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={apply.isPending}
          onClick={() => apply.mutate(repo)}
        >
          {apply.isPending ? "Applying…" : "Apply settings"}
        </Button>
        {apply.error && <span className="text-xs text-destructive">{errorText(apply.error)}</span>}
      </div>
      <p className="text-xs text-muted-foreground">
        Applies this repo's GitHub settings (ruleset, required checks, labels, security, Actions)
        for the version it records. It runs on its own when an update PR merges; use it when that
        apply didn't finish. It never changes files
        {differ > 0 && openPr ? (
          <>: the files above clear when {prLink} merges.</>
        ) : differ > 0 ? (
          <>: the files above clear when an update PR merges.</>
        ) : (
          "."
        )}
      </p>
      {out && (
        <div
          role="status"
          aria-label={`${repo} Apply settings result`}
          className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
        >
          <p className={out.result === "applied" ? "font-medium" : "font-medium text-destructive"}>
            {APPLY_TEXT[out.result]}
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
              Closed <TicketKey ticketKey={out.closedTicket} projectId={projectId} />: Platform
              GitHub settings not applied.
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
              {openPr ? <>Merge {prLink} to bring them up to date.</> : "Open an update PR above."}
            </p>
          )}
        </div>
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
          <Button
            size="sm"
            variant="outline"
            disabled={start.isPending || start.isSuccess}
            onClick={() => start.mutate(c.id)}
          >
            {start.isPending ? "Opening…" : "Start manual update"}
          </Button>
          {start.data?.ticketKey && (
            <span role="status" className="text-xs text-muted-foreground">
              Opened {start.data.ticketKey}
            </span>
          )}
          {start.error && (
            <span className="text-xs text-destructive">{errorText(start.error)}</span>
          )}
        </div>
      )}
    </li>
  );
}
