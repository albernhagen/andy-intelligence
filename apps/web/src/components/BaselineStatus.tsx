import type { BaselineDrift, BaselineRepoStatus } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loading, QueryError } from "@/components/Status";
import { errorText } from "@/lib/api";
import { dateOnly, dateTime } from "@/lib/format";
import { showsError } from "@/lib/live";
import { useBaselineRecheck, useBaselineStatus, useOpenBaselineUpdate } from "@/lib/queries";

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "none");

const KIND_TEXT: Record<BaselineDrift["kind"], string> = {
  missing: "Missing",
  differs: "Differs",
  lines: "Lines",
  seed: "Seed",
  record: "Record",
};

/**
 * Project settings → Baseline (AI-496): each repo's recorded baseline version, its drift from the
 * baseline at the source's main, and Open update PR (the App writes what it may; workflows and
 * agent settings get the CLI command). MCP: `baseline_status`, `open_baseline_update`.
 */
export function BaselineStatus({ projectId }: { projectId: string }) {
  const status = useBaselineStatus(projectId);
  const recheck = useBaselineRecheck(projectId);
  if (status.isPending) return <Loading />;
  if (status.data === undefined || showsError(status))
    return (
      <QueryError error={status.error} what="the baseline" onRetry={() => void status.refetch()} />
    );
  const { connected, repos, cli } = status.data;
  if (!connected)
    return <p className="text-sm text-muted-foreground">Connect GitHub to read the baseline.</p>;
  if (repos.length === 0)
    return <p className="text-sm text-muted-foreground">This project has no repos.</p>;
  return (
    <section aria-label="Baseline" className="space-y-3">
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
        ? "The baseline's own repo: it keeps its own files."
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
  const { record, drift } = status;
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
        {record === null ? ": no .andy/baseline.json" : ""} · baseline at main{" "}
        {short(status.latest)}
        {status.behind ? " (newer)" : ""} · checked {dateTime(status.readAt)}
      </p>
      {drift.length > 0 && (
        <ul aria-label={`${status.repo} drift`} className="divide-y divide-border">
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
      {status.appFixable > 0 && (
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
          <span className="text-xs text-muted-foreground">
            The App also opens this PR on its own after each baseline change, one at a time.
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
    </div>
  );
}
