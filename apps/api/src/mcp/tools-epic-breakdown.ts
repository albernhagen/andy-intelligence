import {
  BREAKDOWN_LIMITS,
  EpicBreakdownProposal,
  TicketKey,
  type EventActor,
} from "@andy/contracts";
import type { EpicBreakdownService, RunService } from "@andy/domain";
import type { EpicDraftService } from "../epic-draft-service";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * MCP tools for epic breakdowns (AI-383, ADR-0155); the UI and REST API have the same controls
 * (`epic-breakdown.ts`). `list_needs_me` lists waiting ones as `epicBreakdowns`.
 * AI-527 (ADR-0205): drafts run directly on Claude when chat is on, as the web panel's do.
 */

interface EpicBreakdownToolDeps {
  breakdowns?: EpicBreakdownService | null;
  runs: Pick<RunService, "requestEpicTask">;
  /** AI-527: direct drafting; absent or null: drafts start agent tasks, as before. */
  epicDrafts?: Pick<EpicDraftService, "draft"> | null;
  actor: EventActor;
}

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const EpicKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(TicketKey)
  .describe('The top-level epic\'s key, e.g. "TRL-3".');
const projectOf = (key: string) => key.split("-")[0]!.toLowerCase();

export function registerEpicBreakdownTools(
  server: McpServer,
  deps: EpicBreakdownToolDeps,
  run: Run,
): void {
  const breakdowns = deps.breakdowns;
  if (!breakdowns) return;

  server.registerTool(
    "start_epic_breakdown",
    {
      description: `Owner only. Drafts a top-level epic's child tickets (epic in an approved milestone): when chat is on, one direct Claude turn (about a minute; returns kind "done" with the new waiting breakdown), else a plan-epic agent task that reads the repo read-only (kind "task" with its runId, about 10-40 minutes; "reason" says why not direct). Either way up to ${BREAKDOWN_LIMITS.tickets} drafted child tickets are stored as a proposal for Andy (Needs-you), plus up to ${BREAKDOWN_LIMITS.questions} open decisions asked as questions on the epic (each required or optional; answer with answer_question). No ticket is created yet. kind "failed" says why nothing was stored. Answering the last required question starts the redraft with the answers by itself; this tool also redrafts a waiting breakdown once it has an answer and no required question is open, or one that asked no questions (the redraft is told to ask its open decisions). Spends Claude quota. Refused, with the reason, when the milestone isn't approved, a breakdown waits (with a required question open, or questions asked and none answered) or was approved, a task for the epic is in flight, at the agent-tasks-at-once dial or the cap across projects, or without a repo or GitHub connection.`,
      inputSchema: { ticket: EpicKey },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ ticket }) =>
      run<object>(() =>
        deps.epicDrafts
          ? deps.epicDrafts.draft(projectOf(ticket), ticket, deps.actor)
          : deps.runs.requestEpicTask(projectOf(ticket), ticket, deps.actor),
      ),
  );

  server.registerTool(
    "submit_epic_breakdown",
    {
      description:
        "Owner only. Stores a top-level epic's drafted child tickets (the result of platform/procedures/plan-epic.md: overview (what, why, how; optional for parity with older drafts), summary, tickets in build order with blockedBy as 0-based sibling indexes, and optional questions: open decisions asked on the epic) as a proposal for Andy. Creates no tickets. Refused under the same rules as start_epic_breakdown's epic checks.",
      inputSchema: { ticket: EpicKey, breakdown: EpicBreakdownProposal },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ ticket, breakdown }) =>
      run(() => breakdowns.propose(projectOf(ticket), ticket, breakdown, deps.actor)),
  );

  server.registerTool(
    "approve_epic_breakdown",
    {
      description:
        "Owner only. Approves the epic's waiting breakdown: creates its drafted tickets under the epic and, by default (upNext true), sends each on in draft order: Ready when it meets the Ready checklist (auto-build takes it), else Up next (auto-refine readies it); upNext false keeps them in Ideas, in order, with type, size, acceptance criteria, touches and blockers set to the created keys. A draft's proposed split epics (`breakdown.proposal.split`, each a title and outcome) are created too, each as a top-level epic on the same milestone with no tickets yet (auto-plan, when on, drafts their breakdowns next); `split` keeps only the listed ones and dismisses the rest. One already on the milestone with the same title is reused. Returns `tickets` and `epics` (the split epics). Starts no build itself (auto-build may); the draft's open questions are withdrawn (their recommendations stand). When the deployment has a queue (AI-894), the approval is claimed and queued instead: it returns at once with `queued: true`, the breakdown `approving` and empty `tickets` and `epics`; the tickets are created in the background (list_needs_me's `epicBreakdowns` row shows `breakdown.ticketIds` growing until it leaves when `approved`). Approving again while it runs is refused; after a failure, it resumes without duplicates.",
      inputSchema: {
        ticket: EpicKey,
        upNext: z
          .boolean()
          .optional()
          .describe(
            "true: send the tickets on to Ready or Up next (AI-482, AI-639). false: keep them in Ideas. Left out: the draft's stored choice, true for new drafts; a resumed approval keeps the first one's choice.",
          ),
        split: z
          .array(
            z
              .number()
              .int()
              .min(0)
              .max(BREAKDOWN_LIMITS.split - 1),
          )
          .max(BREAKDOWN_LIMITS.split)
          .optional()
          .describe(
            "AI-638: 0-based indexes into the draft's proposal.split to create as epics; the rest are dismissed. [] dismisses every one. Default: all proposed. A resumed approval keeps the first one's choice.",
          ),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ ticket, upNext, split }) =>
      run(() =>
        breakdowns.decide(
          projectOf(ticket),
          ticket,
          // Left out: the draft's stored choice, true for new drafts (AI-639).
          {
            decision: "approved",
            ...(upNext === undefined ? {} : { upNext }),
            ...(split === undefined ? {} : { split }),
          },
          deps.actor,
        ),
      ),
  );

  server.registerTool(
    "reject_epic_breakdown",
    {
      description:
        "Owner only. Sends the epic's waiting breakdown back with a note; no tickets are created and its open questions are withdrawn. Then redrafts at once from the note and any answers, as start_epic_breakdown does (direct when chat is on); `redraft` holds that result, or why it didn't start (the send-back stands: call start_epic_breakdown to try again).",
      inputSchema: {
        ticket: EpicKey,
        reason: z
          .string()
          .trim()
          .min(1)
          .max(BREAKDOWN_LIMITS.reason)
          .describe("What to change, for the next draft."),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ ticket, reason }) =>
      run(async () => {
        const project = projectOf(ticket);
        const decided = await breakdowns.decide(
          project,
          ticket,
          { decision: "rejected", reason },
          deps.actor,
        );
        if (!deps.epicDrafts) return decided;
        try {
          return { ...decided, redraft: await deps.epicDrafts.draft(project, ticket, deps.actor) };
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          return { ...decided, redraft: { kind: "failed" as const, reason: why } };
        }
      }),
  );
}
