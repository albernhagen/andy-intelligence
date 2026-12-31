import type { ReactNode } from "react";
import type { Run, RunBlocker } from "@andy/contracts";

/** Sections of the agent task page (`pages/RunPage.tsx`). */

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-1 text-sm">
      <h3 className="heading-section">{title}</h3>
      {children}
    </section>
  );
}

/**
 * AI-386, AI-1474: the packages and Go modules the build stopped for; AI-1435: the PR that adds
 * them, or why there is none.
 */
export function NeededPackages({ run }: { run: Run }) {
  const names = [...run.neededPackages, ...run.neededGoModules.map((m) => m.module)];
  if (names.length === 0) return null;
  const request = run.packagesRequest;
  const pr = request?.pullRequest;
  return (
    <Section title="Packages the repo doesn't have">
      {pr ? (
        <p>
          The build stopped for{" "}
          <code>
            {[
              ...pr.packages.map((p) => `${p.name} ${p.version}`),
              ...pr.goModules.map((m) => `${m.module} ${m.version}`),
            ].join(", ")}
          </code>
          .{" "}
          <a href={pr.url} target="_blank" rel="noopener noreferrer" className="underline">
            PR #{pr.number}
          </a>{" "}
          adds them.
          {pr.goModules.length > 0 &&
            " It waits for Andy if it raises a version, or if a module couldn't be looked up or shown to be 7 days old."}{" "}
          The build starts again on its own when it merges.
        </p>
      ) : (
        <p>
          The build stopped for <code>{names.join(", ")}</code>.
          {request?.note && ` The platform couldn't add them: ${request.note}.`} Add them to the
          repo in a pull request of your own, then start the build again.
        </p>
      )}
    </Section>
  );
}

/**
 * AI-1472: every web search call the task made, from its own log. Queries are agent text: plain
 * text. Nothing shows for a task that has no web search, or until it ends.
 */
export function WebSearches({ run }: { run: Run }) {
  if (run.webSearchCap === null || !run.endedAt) return null;
  const log = run.webSearches;
  return (
    <Section title="Web searches">
      {log === null ? (
        <p>Not recorded: the task ended without its log.</p>
      ) : log.calls.length === 0 ? (
        <p>None. It could make {run.webSearchCap}.</p>
      ) : (
        <ol className="list-decimal space-y-1 pl-5">
          {log.calls.map((c, i) => (
            <li key={i} className="wrap-anywhere">
              <span>{c.query}</span>
              {c.refused && (
                <span className="text-muted-foreground"> (refused, over its limit)</span>
              )}
              {(c.searches ?? 0) > 1 && (
                <span className="text-muted-foreground"> ({c.searches} searches in one call)</span>
              )}
            </li>
          ))}
        </ol>
      )}
      {log !== null && log.omitted > 0 && <p>{log.omitted} more not listed.</p>}
    </Section>
  );
}

/**
 * AI-669: what the task said stopped it, as it reported it (untrusted, plain text). The cause
 * on the ticket says whether the platform is at fault; a blocker alone never says so.
 */
const BLOCKER_KIND_LABEL: Record<RunBlocker["kind"], string> = {
  sandbox_network: "Sandbox network",
  sandbox_path: "Sandbox path",
  missing_tool: "Missing tool",
  missing_credential: "Missing credential",
  other: "Other",
};

export function Blockers({ blockers }: { blockers: RunBlocker[] }) {
  return (
    <Section title="Blockers the task reported">
      <ul className="list-disc space-y-1 pl-5">
        {blockers.map((b, i) => (
          <li key={i}>
            <span className="font-medium">{BLOCKER_KIND_LABEL[b.kind]}:</span> {b.detail}
          </li>
        ))}
      </ul>
    </Section>
  );
}
