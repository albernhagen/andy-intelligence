import {
  ArchitectureSeedService,
  AutoPlan,
  AutoPlanRefused,
  BriefService,
  DomainError,
  EpicBreakdownService,
  FirstFillService,
  MilestoneService,
  NewWorkSortService,
  IdeaReviewService,
  PlanChangeService,
  RefineChats,
  SectionEditService,
  SectionService,
} from "@andy/domain";
import { InMemoryIdeaReviewStore, InMemoryItemChatStore } from "@andy/contracts";
import { SectionChatService } from "../section-chat-service";
import { ItemChatService } from "../chat-item-service";
import { ChatActionCatalog } from "../chat-actions";
import { chatReadTools } from "../chat-read-tools";
import { chatSortTurn } from "../new-work";
import { EpicDraftService } from "../epic-draft-service";
import { PlanChangeDraftService } from "../plan-change-draft-service";
import { RefineChatService } from "../refine-chat-service";
import type { projectServices, VerifyContext } from "./projects";
import { need } from "./types";

export type ProjectsContext = VerifyContext & ReturnType<typeof projectServices>;

/** The brief, milestones, product and architecture sections, and the chats that edit them. */
export function docServices(c: ProjectsContext) {
  const { deps, late, now, host, connection, chat } = c;
  const brief = new BriefService(deps.tracker, host, now);
  late.brief = brief;
  // AI-304: milestones (ADR-0131); each write is logged when the change log is configured.
  const milestoneService = deps.milestones
    ? new MilestoneService(deps.tracker, deps.milestones, c.configChanges, now)
    : null;
  // AI-494: the architecture foundation PR, rendered from the merged brief.
  const architecture = new ArchitectureSeedService(deps.tracker, host, now);
  // AI-740: section edits in place, held as pending changes and sent as one docs PR.
  const sectionEdits = new SectionEditService(deps.tracker, host, now, undefined, async () => {
    const slug = (await connection?.get())?.slug;
    return slug ? `${slug}[bot]` : null;
  });
  late.sectionEdits = sectionEdits;
  // AI-738: product and architecture sections, read from the repo.
  const sections = new SectionService(deps.tracker, host, now, sectionEdits, {
    view: (project) => late.firstFill?.view(project) ?? Promise.resolve(null),
  });
  // AI-742: Ask for changes, the one chat box; proposals become section edits (source chat).
  const sectionChat = new SectionChatService(deps.tracker, sections, sectionEdits, chat, now);
  const services = () => need(late.services, "the services");
  // AI-645 (ADR-0234): Chat with Andy Intelligence, one conversation per anchor.
  const itemChat = new ItemChatService(
    {
      tracker: deps.tracker,
      runs: deps.runs,
      milestones: c.milestones,
      chats: deps.itemChats ?? new InMemoryItemChatStore(),
      // AI-647: a failed task's log, read once per conversation.
      codeHost: host,
    },
    chat,
    now,
    // AI-646: the opted-in MCP tools, for the caller; `services` is set once built.
    (actor) =>
      ChatActionCatalog.of({ ...services(), email: "", actor, projectAccess: deps.projectAccess }),
    // AI-648: MCP read tools inside a turn, as the caller; `services` is set once built.
    (actor) => chatReadTools(services(), actor, c.input.projectAccess),
  );
  // AI-741 (ADR-0297): the first fill drafts every empty section; needs GitHub.
  const firstFill: FirstFillService | null = connection
    ? new FirstFillService({
        tracker: deps.tracker,
        sections,
        edits: sectionEdits,
        runs: deps.runs,
        start: c.runs,
        now,
      })
    : null;
  late.firstFill = firstFill;
  const newWork = new NewWorkSortService({
    tracker: deps.tracker,
    turn: chat ? chatSortTurn(chat) : null,
  });
  // AI-1292 (ADR-0618): ideas review, recommendations per idea on the same chat route.
  const ideaReviews = new IdeaReviewService({
    tracker: deps.tracker,
    milestones: deps.milestones ?? null,
    store: deps.ideaReviews ?? new InMemoryIdeaReviewStore(),
    turn: chat ? chatSortTurn(chat) : null,
    now,
    // Autopilot's reviews run as queued checks, so the hourly repair pass never waits on a turn.
    queue: c.queue,
  });
  // AI-436: a ticket's refine chat, the same way; applying goes through the refine gate.
  const refineChat = new RefineChatService(
    deps.tracker,
    new RefineChats(deps.tracker, c.runs.refineGate(), deps.runs, now),
    host,
    chat,
    now,
  );
  return {
    brief,
    milestoneService,
    architecture,
    sectionEdits,
    sections,
    sectionChat,
    itemChat,
    firstFill,
    newWork,
    ideaReviews,
    refineChat,
  };
}

export type DocsContext = ProjectsContext & ReturnType<typeof docServices>;

/** Epic breakdowns and their drafts, Plan this change, and auto-plan. */
export function planServices(c: DocsContext) {
  const { deps, late, now, runs, service, milestoneService, chat } = c;
  const breakdowns: EpicBreakdownService | null =
    deps.epicBreakdowns && milestoneService
      ? new EpicBreakdownService(
          deps.tracker,
          deps.epicBreakdowns,
          service,
          milestoneService,
          now,
          // AI-536: a draft that waits for Andy is pushed or emailed (Needs-you, AI-793).
          // AI-720: and Autopilot looks at it once its grace period ends.
          // Queued first (it never throws), so a notice failure can't skip it.
          async (epic, waiting) => {
            await late.autopilotDrafts?.schedule(epic.projectId, epic.id);
            if (c.notices) await c.notices.breakdownNeedsYou(epic, waiting);
          },
          // AI-894 (ADR-0300): Andy's approval queues its tickets' creation; no queue: inline.
          c.queue,
        )
      : null;
  late.breakdowns = breakdowns;
  // AI-527: drafting an epic's tickets directly on Claude when chat is on, else an agent task.
  const epicDrafts = breakdowns
    ? new EpicDraftService(deps.tracker, breakdowns, c.brief, chat, runs, deps.runs, now)
    : null;
  late.epicDrafts = epicDrafts;
  // AI-774 (ADR-0311): Plan this change, from pending section edits to milestones, epics and
  // tickets, drafted in one direct model turn. Needs milestones (their store).
  const planChanges = milestoneService
    ? new PlanChangeService(
        deps.tracker,
        milestoneService,
        service,
        c.sectionEdits,
        // AI-896 (ADR-0300): Andy's approval queues its records' creation; no queue: inline.
        { now, queue: c.queue },
      )
    : null;
  const planChangeDrafts = planChanges ? new PlanChangeDraftService(planChanges, chat) : null;
  // AI-546: auto-plan drafts the current milestones' epics' breakdowns on its own, as
  // `system`, capped per project per day; the web and MCP `run_auto_plan` start a sweep.
  const autoPlan =
    breakdowns && milestoneService
      ? new AutoPlan({
          tracker: deps.tracker,
          milestones: milestoneService,
          hasBreakdown: async (projectId, epicId) =>
            (await breakdowns.get(projectId, epicId)).breakdown !== null,
          startBreakdown: async (projectId, epicId) => {
            try {
              await runs.requestEpicTask(projectId, epicId, "system", { auto: true });
            } catch (err) {
              // Refused by a rule or dial before the task ran: no spend, so the claim goes back.
              if (err instanceof DomainError) throw new AutoPlanRefused(err.message);
              throw err;
            }
          },
          now,
        })
      : null;
  return { breakdowns, epicDrafts, planChanges, planChangeDrafts, autoPlan };
}
