import {
  AutopilotAction,
  DO_ALL_MAX,
  configChangeId,
  type AutopilotLog,
  type AutopilotSubject,
  type DoAllPreview,
  type DoAllResult,
  type DoAllRun,
  type EventActor,
  type Project,
  type Question,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { withAction } from "./autopilot";
import { can, requireCan } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Apply recommended on questions (AI-1053, ADR-0488). The inbox's "N questions with a recommended
 * answer" decision lists each open question whose recommendation is one of its options (at most
 * `DO_ALL_MAX` a click, oldest first), then answers each with that option as Andy's own answer.
 * Each answer is one action in its project's Autopilot log, asked by Andy, with Undo, which opens
 * the question again (`AutopilotAnswers.putBack`, refused once the ticket's build started).
 * Autopilot never takes this action on its own: only the click does.
 */

export const APPLY_RECOMMENDED_LABEL = "Apply recommended";

/** Projects one Apply recommended reads at most (ADR-0191: reads are capped before fan-out). */
export const QUESTIONS_PROJECTS_MAX = 25;

/** What the rule reads of a question. */
export type RecommendedQuestion = Pick<Question, "options" | "suggestedAnswer"> &
  Partial<Pick<Question, "recommendation">>;

/** The option a question's recommendation names; null when it has none, or it is no option. */
export function recommendedOption(q: RecommendedQuestion): string | null {
  const answer = q.recommendation?.answer ?? q.suggestedAnswer;
  return answer && q.options.includes(answer) ? answer : null;
}

/**
 * Whether a ticket's questions may be answered this way: not archived, not an epic (its questions
 * belong to its breakdown), and not started building, so the answer's Undo can still reopen them.
 */
export function takesRecommended(
  ticket: Partial<Pick<Ticket, "archived" | "stage" | "type">> | undefined,
): boolean {
  return (
    !!ticket &&
    !ticket.archived &&
    ticket.type !== "epic" &&
    (ticket.stage === "backlog" || ticket.stage === "ready")
  );
}

/**
 * A ticket's open questions as the decisions read them: how many Apply recommended answers, and
 * whether that is every one of them.
 */
export function recommendedOn(
  ticket: Partial<Pick<Ticket, "archived" | "stage" | "type">> | undefined,
  questions: readonly RecommendedQuestion[],
): { recommended: number; allRecommended: boolean } {
  const recommended = takesRecommended(ticket)
    ? questions.filter((q) => recommendedOption(q) !== null).length
    : 0;
  return { recommended, allRecommended: recommended > 0 && recommended === questions.length };
}

/**
 * A short fingerprint of what Andy saw in the preview: the question, its options and its
 * recommendation. A run skips a question whose fingerprint changed since (FNV-1a, 32 bits).
 */
export function questionPin(q: Pick<Question, "text" | "options">, answer: string): string {
  let h = 0x811c9dc5;
  for (const ch of [q.text, ...q.options, answer].join("\u0000")) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `q${h.toString(16).padStart(8, "0")}`;
}

/** One question Apply recommended would answer. */
interface Candidate {
  projectId: string;
  subject: AutopilotSubject;
  question: Question;
  ticket: Ticket;
  answer: string;
  pin: string;
}

const left = (
  projectId: string,
  subject: AutopilotSubject,
  outcome: "skipped" | "failed",
  text: string,
): DoAllResult => ({ projectId, subject, outcome, text: text.slice(0, 600), actionId: null });

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "apply-recommended", ...fields }));
}

export class ApplyRecommended {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "listProjects" | "getProject" | "listTickets" | "listQuestions"
    >,
    private readonly log: Pick<AutopilotLog, "update">,
    private readonly tickets: Pick<TicketService, "answer">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The questions it would answer, oldest first, at most `DO_ALL_MAX`; nothing is answered. */
  async preview(actor: EventActor, projectId: string | null): Promise<DoAllPreview> {
    const all = await this.candidates(actor, projectId);
    return {
      cluster: "questions",
      label: APPLY_RECOMMENDED_LABEL,
      rows: all.slice(0, DO_ALL_MAX).map((c) => ({
        projectId: c.projectId,
        subject: c.subject,
        act: true,
        why: null,
        text: `Answer: "${c.answer}".`.slice(0, 600),
        pin: c.pin,
      })),
      more: Math.max(0, all.length - DO_ALL_MAX),
    };
  }

  /**
   * Answers the questions the preview showed (`ids`), each read again first. One answered,
   * changed (its pin differs) or gone since is skipped; a project the caller may not answer in is
   * refused for that row; one failure doesn't stop the rest. One result per id.
   */
  async run(
    actor: EventActor,
    projectId: string | null,
    ids: readonly string[],
    via: "web" | "mcp",
    pins: Readonly<Record<string, string>> = {},
  ): Promise<DoAllRun> {
    const wanted = [...new Set(ids)].slice(0, DO_ALL_MAX);
    const now = new Map((await this.candidates(actor, projectId)).map((c) => [c.subject.id, c]));
    const results: DoAllResult[] = [];
    for (const id of wanted) {
      const row = now.get(id);
      if (!row) {
        results.push(
          left(
            projectId ?? "unknown",
            { type: "question", id, title: id },
            "skipped",
            "It is no longer open with a recommended answer: answered or changed since the list was shown.",
          ),
        );
        continue;
      }
      // Every id needs the pin its preview row showed: without one, nothing proves the answer is
      // the one the caller saw.
      const pin = pins[id];
      if (pin !== row.pin) {
        results.push(
          left(
            row.projectId,
            row.subject,
            "skipped",
            pin === undefined
              ? "No pin from the preview was sent for it: preview again and pass each row's pin."
              : "It changed since the list was shown: open it to read the new version.",
          ),
        );
        continue;
      }
      results.push(await this.answerOne(actor, row, via));
    }
    return { cluster: "questions", results };
  }

  private async answerOne(
    actor: EventActor,
    row: Candidate,
    via: "web" | "mcp",
  ): Promise<DoAllResult> {
    const { projectId, subject, question, ticket, answer } = row;
    if (!can(actor, "answer_question", projectId)) {
      return left(projectId, subject, "failed", "You can't answer questions in its project.");
    }
    try {
      await this.tickets.answer(question.id, answer, via === "web" ? "ui" : "mcp", actor);
    } catch (err) {
      return left(projectId, subject, "failed", `It couldn't: ${String(err)}`);
    }
    const reason = `Answered "${question.text}" with the recommended option "${answer}".`.slice(
      0,
      500,
    );
    try {
      const action = AutopilotAction.parse({
        id: configChangeId(),
        projectId,
        kind: "answer_recommended",
        subject: {
          type: "ticket",
          id: ticket.id,
          title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
        },
        reason,
        at: this.now().toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        askedBy: actor,
        restore: {
          stage: ticket.stage === "ready" ? "ready" : "backlog",
          needsYouReason: ticket.needsYouReason,
          sentBackReason: ticket.sentBackReason,
          answers: { questionIds: [question.id], assumptionIds: [] },
        },
      });
      await this.log.update(projectId, (state) => ({
        state: { actions: withAction(state?.actions ?? [], action) },
        result: null,
      }));
      return { projectId, subject, outcome: "done", text: reason, actionId: action.id };
    } catch (err) {
      // The answer stands; only its Undo is missing.
      log("ERROR", "answer not logged", { projectId, questionId: question.id, error: String(err) });
      return {
        projectId,
        subject,
        outcome: "done",
        text: `${reason} Its Undo couldn't be logged: reopen the question on the ticket instead.`.slice(
          0,
          600,
        ),
        actionId: null,
      };
    }
  }

  /** Open questions with a recommended option, in every project in scope, oldest first. */
  private async candidates(actor: EventActor, projectId: string | null): Promise<Candidate[]> {
    const projects: Project[] = projectId
      ? [await this.tracker.getProject(projectId)].filter((p): p is Project => p !== null)
      : (await this.tracker.listProjects()).slice(0, QUESTIONS_PROJECTS_MAX);
    const out: Candidate[] = [];
    for (const { id: p } of projects) {
      // Authz: the caller's access on every project read (AGENTS.md).
      requireCan(actor, "answer_question", p);
      const open = await this.tracker.listQuestions({ projectId: p, status: "open" });
      if (open.length === 0) continue;
      const tickets = new Map(
        (await this.tracker.listTickets(p, { needsAttention: true })).map((t) => [t.id, t]),
      );
      for (const q of open) {
        const ticket = tickets.get(q.ticketId);
        const answer = recommendedOption(q);
        if (!answer || !ticket || !takesRecommended(ticket) || q.projectId !== p) continue;
        out.push({
          projectId: p,
          subject: {
            type: "question",
            id: q.id,
            title: `${ticket.key}: ${q.text}`.slice(0, 200),
          },
          question: q,
          ticket,
          answer,
          pin: questionPin(q, answer),
        });
      }
    }
    return out.sort((a, b) => a.question.createdAt.localeCompare(b.question.createdAt));
  }
}
