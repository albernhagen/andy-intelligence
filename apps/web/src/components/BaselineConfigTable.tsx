import { useState } from "react";
import type {
  BaselineCatchUpItem,
  BaselineConfigItem,
  BaselineItemGroup,
  BaselineItemState,
  BaselineRepoStatus,
} from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Loading, QueryError } from "@/components/Status";
import { errorText } from "@/lib/api";
import { showsError } from "@/lib/live";
import { deviationLabel } from "@/lib/project-settings-sections";
import {
  useBaselineConfig,
  useBaselineStatus,
  useSetBaselineItem,
  useSetCatchUpSkip,
  useSetRequiredChecks,
} from "@/lib/baseline-queries";

const STATES: { value: BaselineItemState; label: string }[] = [
  { value: "follow", label: "Follow" },
  { value: "off", label: "Off" },
  { value: "keep-local", label: "Keep local" },
];

const GROUPS: { id: BaselineItemGroup; title: string }[] = [
  { id: "workflow", title: "Workflows" },
  { id: "agent", title: "Agent settings" },
  { id: "file", title: "Files" },
  { id: "lines", title: "Required lines" },
  { id: "rule", title: "GitHub ruleset rules" },
];

/** Drift per path, from the drift read when it is loaded: "repo: kind" for each repo it differs in. */
type DriftByPath = Map<string, string[]>;
type Missing = { repo: string; checks: string[] }[];

/** Drift per path, and (AI-795) each repo's required checks no ci-project.yml job reports. */
function driftByRepo(repos: BaselineRepoStatus[]): { byPath: DriftByPath; missing: Missing } {
  const byPath: DriftByPath = new Map();
  const missing: Missing = [];
  for (const repo of repos) {
    if (repo.state !== "read") continue;
    for (const d of repo.drift) {
      byPath.set(d.path, [...(byPath.get(d.path) ?? []), `${repo.repo}: ${d.kind}`]);
    }
    if (repo.missingChecks.length > 0)
      missing.push({ repo: repo.repo, checks: repo.missingChecks });
  }
  return { byPath, missing };
}

/**
 * Project settings → Platform files config table (AI-586, ADR-0217): every baseline item with its
 * state (Follow, Off, Keep local), reason and drift; security-floor items are locked. Off and keep
 * local ask for a reason before saving; each save is in Settings changes with Revert. AI-795: the
 * project's own required checks (jobs from its `ci-project.yml`). MCP: `get_baseline_config`,
 * `set_setting` (`baselineItem`, `requiredChecks`, `catchUpSkip`).
 */
export function BaselineConfigTable({ projectId }: { projectId: string }) {
  const config = useBaselineConfig(projectId);
  const drift = useBaselineStatus(projectId).data;
  if (config.isPending) return <Loading />;
  if (config.data === undefined || showsError(config))
    return (
      <QueryError
        error={config.error}
        what="the platform files configuration"
        onRetry={() => void config.refetch()}
      />
    );
  const { items, catchUps, deviations, floorIgnored, stale, requiredChecks, platformChecks } =
    config.data;
  const { byPath, missing } = driftByRepo(drift?.repos ?? []);
  return (
    <section aria-label="Platform files configuration" className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="font-medium">Configuration</h4>
        <Badge variant={deviations > 0 ? "attention" : "success"}>
          {deviations === 0 ? "Follows the platform files" : deviationLabel(deviations)}
        </Badge>
        <span className="text-xs text-muted-foreground">
          Follow: the update PR writes it and a difference counts as out of date. Off: never
          written, its required checks dropped. Keep local: the repo's version stays, checks stay
          required.
        </span>
      </div>
      {floorIgnored.length > 0 && (
        <p className="text-xs text-attention">
          Ignored, on the security floor: {floorIgnored.join(", ")}.
        </p>
      )}
      {stale.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Ignored, no longer in the platform files: {stale.join(", ")}.
        </p>
      )}
      {GROUPS.map((g) => {
        const rows = items.filter((i) => i.group === g.id);
        if (rows.length === 0) return null;
        return (
          <div key={g.id} className="rounded-md border border-border text-sm">
            <h5 className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">
              {g.title}
            </h5>
            <ul aria-label={g.title} className="divide-y divide-border">
              {rows.map((item) => (
                <ItemRow
                  key={`${item.kind}:${item.id}`}
                  projectId={projectId}
                  item={item}
                  drift={byPath.get(item.id) ?? []}
                />
              ))}
            </ul>
          </div>
        );
      })}
      <RequiredChecks
        projectId={projectId}
        checks={requiredChecks}
        platformChecks={platformChecks}
        missing={missing}
      />
      {catchUps.length > 0 && (
        <div className="rounded-md border border-border text-sm">
          <h5 className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">
            Manual updates this project skips
          </h5>
          <ul aria-label="Manual update skips" className="divide-y divide-border">
            {catchUps.map((c) => (
              <CatchUpSkipRow key={c.id} projectId={projectId} catchUp={c} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function ItemRow({
  projectId,
  item,
  drift,
}: {
  projectId: string;
  item: BaselineConfigItem;
  drift: string[];
}) {
  const set = useSetBaselineItem(projectId);
  // A deviation being drafted: the state picked and its reason, not saved until Save.
  const [draft, setDraft] = useState<{ state: BaselineItemState; reason: string } | null>(null);
  const pick = (state: BaselineItemState) => {
    if (state === "follow") {
      setDraft(null);
      if (item.state !== "follow") set.mutate({ kind: item.kind, id: item.id, state });
      return;
    }
    setDraft({ state, reason: item.state === state ? (item.reason ?? "") : "" });
  };
  const shown = draft?.state ?? item.state;
  const reasonId = `reason-${item.kind}-${item.id}`;
  return (
    <li aria-label={item.id} className="space-y-1 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all text-xs">{item.id}</code>
        {drift.length > 0 && <Badge variant="attention">{drift.join(" · ")}</Badge>}
        {item.floor ? (
          <span className="flex items-center gap-2">
            <Badge title="Security floor: always follows the platform files">Locked</Badge>
            <span className="text-xs text-muted-foreground">Follows</span>
          </span>
        ) : (
          <Segmented label={`State of ${item.id}`} value={shown} options={STATES} onChange={pick} />
        )}
      </div>
      {item.checks.length > 0 && shown === "off" && (
        <p className="text-xs text-muted-foreground">
          Drops required {item.checks.length === 1 ? "check" : "checks"}: {item.checks.join(", ")}
        </p>
      )}
      {draft ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            set.mutate(
              { kind: item.kind, id: item.id, state: draft.state, reason: draft.reason.trim() },
              { onSuccess: () => setDraft(null) },
            );
          }}
        >
          <label htmlFor={reasonId} className="sr-only">
            Reason for {item.id}
          </label>
          <Input
            id={reasonId}
            className="h-8 min-w-0 flex-1"
            placeholder={`Why ${draft.state === "off" ? "off" : "keep local"} (required)`}
            maxLength={500}
            value={draft.reason}
            onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
            autoFocus
          />
          <Button size="sm" type="submit" disabled={set.isPending || draft.reason.trim() === ""}>
            {set.isPending ? "Saving…" : "Save"}
          </Button>
          <Button size="sm" variant="outline" type="button" onClick={() => setDraft(null)}>
            Cancel
          </Button>
          <p className="w-full text-xs text-muted-foreground">
            The reason is written to the repo's <code>.andy/baseline.json</code> and the update PR,
            so a public repo shows it.
          </p>
        </form>
      ) : (
        item.reason && (
          <p className="text-xs text-muted-foreground">
            {item.reason}
            {item.keptAtVersion ? ` · kept at ${item.keptAtVersion.slice(0, 7)}` : ""}
          </p>
        )
      )}
      {set.error && <p className="text-xs text-destructive">{errorText(set.error)}</p>}
    </li>
  );
}

function CatchUpSkipRow({
  projectId,
  catchUp,
}: {
  projectId: string;
  catchUp: BaselineCatchUpItem;
}) {
  const set = useSetCatchUpSkip(projectId);
  const [reason, setReason] = useState<string | null>(null);
  const reasonId = `skip-${catchUp.id}`;
  return (
    <li aria-label={catchUp.title} className="space-y-1 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">{catchUp.title}</span>
        {catchUp.skipReason ? (
          <>
            <Badge>Skipped</Badge>
            <ActionButton
              mutation={set}
              variables={{ catchUpId: catchUp.id, reason: null }}
              pending="Saving…"
              done={false}
              // The row's error line below also covers the skip form.
              showError={false}
              size="sm"
              variant="outline"
            >
              Don't skip
            </ActionButton>
          </>
        ) : (
          reason === null && (
            <Button size="sm" variant="outline" onClick={() => setReason("")}>
              Skip here
            </Button>
          )
        )}
      </div>
      {catchUp.skipReason && <p className="text-xs text-muted-foreground">{catchUp.skipReason}</p>}
      {reason !== null && !catchUp.skipReason && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            set.mutate(
              { catchUpId: catchUp.id, reason: reason.trim() },
              { onSuccess: () => setReason(null) },
            );
          }}
        >
          <label htmlFor={reasonId} className="sr-only">
            Reason to skip {catchUp.title}
          </label>
          <Input
            id={reasonId}
            className="h-8 min-w-0 flex-1"
            placeholder="Why it doesn't apply here (required)"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            autoFocus
          />
          <Button size="sm" type="submit" disabled={set.isPending || reason.trim() === ""}>
            {set.isPending ? "Saving…" : "Save"}
          </Button>
          <Button size="sm" variant="outline" type="button" onClick={() => setReason(null)}>
            Cancel
          </Button>
        </form>
      )}
      {set.error && <p className="text-xs text-destructive">{errorText(set.error)}</p>}
    </li>
  );
}

/**
 * AI-795: jobs from the project's own `ci-project.yml` that its main ruleset requires after the
 * platform's checks, so applying platform settings keeps them. Each change saves the whole list.
 */
function RequiredChecks({
  projectId,
  checks,
  platformChecks,
  missing,
}: {
  projectId: string;
  checks: string[];
  platformChecks: string[];
  missing: Missing;
}) {
  const set = useSetRequiredChecks(projectId);
  const [name, setName] = useState("");
  const inputId = `required-check-${projectId}`;
  // Cast: React Query reads an undefined callback as none; only its types refuse undefined.
  const save = (next: string[], onSuccess?: () => void) =>
    set.mutate(next, { onSuccess: onSuccess as () => void });
  return (
    <div className="rounded-md border border-border text-sm">
      <h5 className="border-b border-border px-3 py-1.5 text-xs font-medium text-muted-foreground">
        Required checks from ci-project.yml
      </h5>
      <div className="space-y-2 px-3 py-2">
        <p className="text-xs text-muted-foreground">
          Jobs from the repo's <code>.github/workflows/ci-project.yml</code> that must pass before a
          PR merges, after the platform's checks. A change reaches the repo's ruleset when you press
          Apply settings above or its next update PR merges; later applies keep it. A name no job
          reports blocks every merge until it is fixed.
        </p>
        {checks.length > 0 ? (
          <ul aria-label="Project required checks" className="flex flex-wrap gap-2">
            {checks.map((c) => (
              <li key={c} className="flex items-center gap-1">
                <Badge>{c}</Badge>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Remove ${c}`}
                  disabled={set.isPending}
                  onClick={() => save(checks.filter((x) => x !== c))}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            None: only the platform's checks must pass.
          </p>
        )}
        {missing.map((m) => (
          <p key={m.repo} className="text-xs text-attention">
            {m.repo}: no job in ci-project.yml reports {m.checks.join(", ")}, so every PR waits on{" "}
            {m.checks.length === 1 ? "it" : "them"}. Add the job, or remove the name here.
          </p>
        ))}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save([...checks, name.trim()], () => setName(""));
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            Job name from ci-project.yml
          </label>
          <Input
            id={inputId}
            className="h-8 min-w-0 flex-1"
            placeholder="Job name from ci-project.yml, e.g. check-go"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Button size="sm" type="submit" disabled={set.isPending || name.trim() === ""}>
            {set.isPending ? "Saving…" : "Add"}
          </Button>
        </form>
        {platformChecks.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Already required by the platform: {platformChecks.join(", ")}.
          </p>
        )}
        {set.error && <p className="text-xs text-destructive">{errorText(set.error)}</p>}
      </div>
    </div>
  );
}
