import {
  POST_DEPLOY_CRITERIA_MAX,
  POST_DEPLOY_CRITERION_MAX,
  canTickPostDeploy,
  postDeployCriteriaOf,
  type Ticket,
} from "@andy/contracts";
import { useTicketSave } from "@/components/InlineEdit";
import { Checkbox } from "@/components/ui/checkbox";

/** The section's title, as the timeline and MCP name it. */
export const POST_DEPLOY_TITLE = "Checked after deploy";

/**
 * What happens to the ticket after its deploy (ADR-0270), in one line and one sentence. Every
 * deploy gets a health check; only ticked criteria get a post-deploy check.
 */
export function postDeploySummary(t: Pick<Ticket, "acceptanceCriteria" | "postDeployCriteria">): {
  line: string;
  detail: string;
} {
  const ticked = postDeployCriteriaOf(t).length;
  if (t.postDeployCriteria === null) {
    return {
      line: "Not judged yet: health check only",
      detail:
        "Refine ticks the criteria a post-deploy check can see on the live app without signing in. Until one is ticked, the ticket goes to Done after the deploy's health check, as deployed, not verified.",
    };
  }
  if (ticked === 0) {
    return {
      line: "Health check only",
      detail:
        "No criterion can be seen on the live app without signing in, so the ticket goes to Done after the deploy's health check, as deployed, not verified. Tick one to have it checked.",
    };
  }
  return {
    line: `Post-deploy check on ${ticked} of ${t.acceptanceCriteria.length} criteria`,
    detail:
      "After the deploy's health check, a post-deploy check opens the live app without signing in and checks the ticked criteria. The rest aren't checked.",
  };
}

/** Why an unticked criterion can't be ticked (the field's caps), or null when it can. */
export function tickBlock(criterion: string, ticked: ReadonlySet<string>): string | null {
  if (ticked.has(criterion)) return null;
  if (!canTickPostDeploy(criterion)) {
    return `Too long to tick: shorten it to ${POST_DEPLOY_CRITERION_MAX} characters or fewer.`;
  }
  if (ticked.size >= POST_DEPLOY_CRITERIA_MAX) {
    return `At most ${POST_DEPLOY_CRITERIA_MAX} criteria can be ticked.`;
  }
  return null;
}

/**
 * ADR-0270: which acceptance criteria the post-deploy check looks at, collapsed to one line like
 * "How it runs". Ticking saves at once, with Undo in the toast. Only for a project that deploys.
 */
export function PostDeployCriteria({ ticket: t }: { ticket: Ticket }) {
  const s = useTicketSave(t, POST_DEPLOY_TITLE);
  const ticked = new Set(postDeployCriteriaOf(t));
  const { line, detail } = postDeploySummary(t);
  const toggle = (criterion: string, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(criterion);
    else next.delete(criterion);
    s.save({ postDeployCriteria: t.acceptanceCriteria.filter((c) => next.has(c)) });
  };
  return (
    <details aria-label={POST_DEPLOY_TITLE} className="group space-y-3">
      <summary className="cursor-pointer list-none space-y-0.5">
        <span className="block text-sm font-medium">
          {POST_DEPLOY_TITLE}{" "}
          <span aria-hidden className="text-muted-foreground group-open:hidden">
            ▸
          </span>
          <span aria-hidden className="hidden text-muted-foreground group-open:inline">
            ▾
          </span>
        </span>
        <span className="block text-xs text-muted-foreground">{line}</span>
      </summary>
      <p className="max-w-prose text-xs text-muted-foreground">{detail}</p>
      <ul className="space-y-2">
        {t.acceptanceCriteria.map((c, i) => {
          const why = tickBlock(c, ticked);
          return (
            <li key={`${i}:${c}`}>
              <label className="flex cursor-pointer items-start gap-2 text-sm max-sm:min-h-11">
                <span className="flex h-5 items-center">
                  <Checkbox
                    checked={ticked.has(c)}
                    disabled={s.pending || why !== null}
                    onCheckedChange={(on) => toggle(c, on === true)}
                  />
                </span>
                <span className="min-w-0 break-words">
                  {c}
                  {why && <span className="block text-xs text-muted-foreground">{why}</span>}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {s.error}
    </details>
  );
}
