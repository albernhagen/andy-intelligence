import type { ReactNode } from "react";
import type { PackagesRequest, RunBlocker } from "@andy/contracts";

/** Sections of the agent task page (`pages/RunPage.tsx`). */

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-1 text-sm">
      <h3 className="heading-section">{title}</h3>
      {children}
    </section>
  );
}

/** AI-386: packages the build stopped for; AI-1435: the PR that adds them, or why there is none. */
export function NeededPackages({
  names,
  request,
}: {
  names: string[];
  request: PackagesRequest | null | undefined;
}) {
  const pr = request?.pullRequest;
  return (
    <Section title="Packages the repo doesn't have">
      {pr ? (
        <p>
          The build stopped for{" "}
          <code>{pr.packages.map((p) => `${p.name} ${p.version}`).join(", ")}</code>.{" "}
          <a href={pr.url} target="_blank" rel="noopener noreferrer" className="underline">
            PR #{pr.number}
          </a>{" "}
          adds them. The build starts again on its own when it merges.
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
