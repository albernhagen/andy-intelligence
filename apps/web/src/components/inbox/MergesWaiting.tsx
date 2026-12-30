import { Fragment } from "react";
import { protectedFileList } from "@andy/domain";
import { TicketKey } from "@/components/TicketKey";
import type { MergeWaitReason, PlanPackage, WaitingMerge } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { MergeOnGitHub } from "./MergeOnGitHub";
import { InlineMarkdown } from "@/components/Markdown";
import { MergeEvidence } from "./MergeEvidence";

/** Why a clean PR is Andy's to merge, in words (ADR-0124). */
export const MERGE_REASON_TEXT: Partial<Record<MergeWaitReason, string>> = {
  mode_not_set: "no merge mode saved",
  mode_manual: "manual mode",
  mode_epic: "epic mode",
  kept_path: "touches an owner-merge file",
  high_risk_path: "touches a high-risk path (low-risk mode)",
  accepted_label: "a review finding you accepted",
  // AI-872: the merge check holds a green PR only for what Andy settles by merging it himself.
  gate_not_clean: "the merge check holds it for you",
};

/** "touches a owner-merge file, manual mode": every reason the PR is Andy's. */
export const mergeWhy = (m: WaitingMerge) =>
  m.reasons.map((r) => MERGE_REASON_TEXT[r] ?? r).join(", ");

/** Why a PR with protected files waits (AI-733, ADR-0388): one line on the card. */
export const PROTECTED_WAIT_TEXT =
  "Waits for you: it changes files only you merge, so no merge mode or session merges it.";

/**
 * "Protected files: Andy reviews" (AI-733): the shared builder's groups, and how many are left out.
 * The files are the ones the gate recorded, which can miss a kept file, so the badge keeps the
 * kept-path reason; the "only you merge" line shows only when a kept path holds the PR.
 */
function ProtectedFiles({ files, kept }: { files: string[]; kept: boolean }) {
  const list = protectedFileList(files);
  return (
    <section aria-label="Protected files: Andy reviews" className="space-y-1">
      <h4 className="heading-group">Protected files: Andy reviews</h4>
      {kept && <p>{PROTECTED_WAIT_TEXT}</p>}
      <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {list.groups.map((g) => (
          <Fragment key={g.kind}>
            <dt className="text-xs text-muted-foreground">{g.label}</dt>
            <dd className="space-y-0.5">
              <p className="font-mono text-xs break-all">{g.files.join(", ")}</p>
              <p className="text-xs">{g.controls}</p>
              <p className="text-xs">
                <span className="font-medium">Check: </span>
                {g.check}
              </p>
            </dd>
          </Fragment>
        ))}
      </dl>
      {list.more > 0 && (
        <p className="text-xs text-muted-foreground tabular-nums">and {list.more} more</p>
      )}
    </section>
  );
}

/**
 * "New npm packages" (AI-1437, ADR-0707): what the build's PR adds, where, and why it is needed
 * (agent text, shown as text), so Andy judges each package before he merges.
 */
function NewPackages({ packages }: { packages: PlanPackage[] }) {
  return (
    <section aria-label="New npm packages" className="space-y-1">
      <h4 className="heading-group">New npm packages</h4>
      <ul className="max-w-2xl space-y-1">
        {packages.map((p) => (
          <li key={p.name}>
            <p className="text-xs break-all">
              <span className="font-mono">{p.name}</span>{" "}
              <span className="text-muted-foreground">
                {p.kind}, {p.workspace === "." ? "repo root" : p.workspace}
              </span>
            </p>
            <p className="text-xs break-words">{p.why}</p>
            {p.script && (
              <p className="text-xs break-all">
                Adds the script{" "}
                <span className="font-mono">
                  {p.script.name}: {p.script.command}
                </span>
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A clean PR the merge mode leaves for Andy (AI-218), picked in the inbox (AI-371): its ticket,
 * the PR, why it is his, the evidence (AI-548: checks, reviews, diff, risk, coverage) and its
 * release note (the PR author's text, shown as text). Merging or closing the PR drops it from the
 * inbox. Its one action opens the PR on GitHub, where Andy merges it (AI-1284); it sticks to the
 * bottom of the view, so it stays in reach however long the card is.
 */
export function MergeDetail({ merge: m }: { merge: WaitingMerge }) {
  return (
    <article aria-label={`${m.ticketKey}: ${m.ticketTitle}`} className="space-y-3 text-sm">
      <header className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>Waiting for your merge</span>
        <TicketKey
          ticketKey={m.ticketKey}
          projectId={m.projectId}
          navOpen
          className="font-mono text-xs text-foreground max-sm:inline-flex max-sm:min-h-11 max-sm:items-center"
        />
      </header>
      <h3 className="text-lg font-semibold">{m.ticketTitle}</h3>
      <p className="flex flex-wrap items-center gap-2">
        <a
          href={m.prUrl}
          rel="noreferrer"
          className="inline-flex items-center tabular-nums underline underline-offset-2 max-sm:min-h-11"
        >
          PR #{m.prNumber}
        </a>
        {mergeWhy(m) && <Badge variant="attention">Yours: {mergeWhy(m)}</Badge>}
      </p>
      {m.newPackages && m.newPackages.length > 0 && <NewPackages packages={m.newPackages} />}
      {m.protectedFiles.length > 0 && (
        <ProtectedFiles files={m.protectedFiles} kept={m.reasons.includes("kept_path")} />
      )}
      {m.evidence && <MergeEvidence evidence={m.evidence} prUrl={m.prUrl} />}
      {m.note ? (
        <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {m.note.whatChanged && <Line label="What changed">{m.note.whatChanged}</Line>}
          {m.note.howItWorks && <Line label="How it works">{m.note.howItWorks}</Line>}
          {m.note.needsYou && <Line label="Needs you">{m.note.needsYou}</Line>}
        </dl>
      ) : (
        <p className="text-xs text-muted-foreground">No release note read.</p>
      )}
      <div className="sticky bottom-0 z-10 -mx-1 border-t border-border bg-background px-1 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] empty:hidden">
        <MergeOnGitHub prUrl={m.prUrl} number={m.prNumber} queue={m.queue} />
      </div>
    </article>
  );
}

function Line({ label, children }: { label: string; children: string }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>
        <InlineMarkdown>{children}</InlineMarkdown>
      </dd>
    </>
  );
}
