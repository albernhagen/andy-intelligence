import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  BriefAnswers,
  BriefFound,
  BriefChatTurnRequest,
  BriefChatView,
  BriefDraft,
  BriefDraftTaskRequest,
  DraftAnswerRequest,
  ProposedPullRequest,
  Run,
} from "@andy/contracts";
import type { BriefService, RunService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { BriefChatService } from "./brief-chat-service";
import { BriefAnswerResult, BriefRedraftOutcome, type BriefQuestions } from "./brief-questions";
import { streamChatTurn } from "./chat-sse";
import type { RouteModule } from "./services";

/**
 * The project brief's write and its state (AI-107, AI-373). The write (ADR-0053 "What the API
 * does"): owner-only answers in,
 * a PR on the project's repo out. The MCP tool `submit_brief` calls the same service.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

export const BriefSubmissionView = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("opened"),
    pullRequest: ProposedPullRequest,
    /** A brief existed on the default branch; the PR replaces it. */
    revised: z.boolean(),
  }),
  z.object({ status: z.literal("unchanged") }),
]);

const Prefill = z.object({
  idea: z.string().optional(),
  problem: z.string().optional(),
  users: z.string().optional(),
  business: z.string().optional(),
});
/** The setup path's read (AI-373): is the brief on the default branch; discovery's answers. */
export const BriefStatusView = z.discriminatedUnion("readable", [
  z.object({ readable: z.literal(true), onDefaultBranch: z.boolean(), prefill: Prefill }),
  z.object({ readable: z.literal(false), problem: z.string(), prefill: Prefill }),
]);

/** The Brief page's read (AI-484): the file, its answers read back, and an open brief PR. */
export const BriefCurrentView = z.discriminatedUnion("readable", [
  z.object({
    readable: z.literal(true),
    repo: z.string(),
    defaultBranch: z.string(),
    markdown: z.string().nullable(),
    answers: BriefFound.nullable(),
    exact: z.boolean(),
    pullRequest: ProposedPullRequest.nullable(),
  }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);

const currentRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief/current",
  request: { params: ProjectParams },
  responses: {
    200: json(
      BriefCurrentView,
      "The brief on the default branch, its answers and an open brief PR",
    ),
    403: json(ErrorBody, "Only the owner reads the brief"),
    404: json(ErrorBody, "No such project"),
  },
});

const editRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief/edit",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: BriefAnswers } }, required: true },
  },
  responses: {
    201: json(BriefSubmissionView, "A PR proposes the edited brief, changing only the brief"),
    200: json(BriefSubmissionView, "The brief on the default branch is already this; no PR"),
    400: json(ErrorBody, "Invalid answers"),
    403: json(ErrorBody, "Only the owner edits the brief"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "A brief PR is open (details link it): merge or close it first"),
    422: json(
      ErrorBody,
      "A section is over its word cap (details name it), or no repo with the App (GitHub not connected)",
    ),
    429: json(ErrorBody, "The hourly cap on brief PRs is reached"),
  },
});

const statusRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief",
  request: { params: ProjectParams },
  responses: {
    200: json(
      BriefStatusView,
      "Whether the brief is on the default branch, with discovery's answers",
    ),
    403: json(ErrorBody, "Only the owner reads the brief's state"),
    404: json(ErrorBody, "No such project"),
  },
});

const submitRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: BriefAnswers } }, required: true },
  },
  responses: {
    201: json(BriefSubmissionView, "A PR proposes the rendered brief"),
    200: json(BriefSubmissionView, "The brief on the default branch is already this; no PR"),
    400: json(ErrorBody, "Invalid answers"),
    403: json(ErrorBody, "Only the owner submits a brief"),
    404: json(ErrorBody, "No such project"),
    422: json(
      ErrorBody,
      "A section is over its word cap (details name it), or no repo with the App (GitHub not connected)",
    ),
    429: json(ErrorBody, "The hourly cap on brief PRs is reached"),
  },
});

const draftRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief/draft",
  request: { params: ProjectParams },
  responses: {
    200: json(z.object({ draft: BriefDraft.nullable() }), "The latest brief draft, or null"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

const draftTaskRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief/draft/agent-task",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: BriefDraftTaskRequest } }, required: true },
  },
  responses: {
    201: json(Run, "A draft-brief agent task started on the notes"),
    400: json(ErrorBody, "Invalid notes or feedback"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(
      ErrorBody,
      "A draft-brief task is in flight, the caps are reached, or no draft to redraft",
    ),
    422: json(ErrorBody, "No repo"),
    502: json(ErrorBody, "Couldn't start it: GitHub isn't connected"),
    503: json(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
  },
});

const answerRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief/draft/answers",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: DraftAnswerRequest } }, required: true },
  },
  responses: {
    200: json(
      BriefAnswerResult,
      "Answered; when it settled the last open decision, the redraft it started (AI-502)",
    ),
    400: json(ErrorBody, "Invalid answer"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "No draft, it changed since it was read, or it has no such question"),
  },
});

const redraftRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief/draft/redraft",
  request: { params: ProjectParams },
  responses: {
    200: json(BriefRedraftOutcome, "Redrafted in a chat turn, a task started, or why not"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "No answer yet, or a required question is still open"),
  },
});

/** A draft's questions (AI-502, ADR-0198); MCP `answer_brief_question`, `redraft_brief`. */
export function registerBriefQuestionRoutes(
  app: OpenAPIHono<AuthEnv>,
  questions: BriefQuestions,
): void {
  app.openapi(answerRoute, async (c) =>
    c.json(
      await questions.answer(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
  app.openapi(redraftRoute, async (c) =>
    c.json(
      await questions.redraft(c.req.valid("param").projectId, actorOf(c.get("identity"))),
      200,
    ),
  );
}

const chatViewRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief/chat",
  request: { params: ProjectParams },
  responses: {
    200: json(BriefChatView, "The brief chat, whether chat is on, and the latest draft"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

const chatTurnRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/brief/chat",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: BriefChatTurnRequest } }, required: true },
  },
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description:
        "Server-sent events, each `data` a BriefChatStreamEvent: `text` and `fetch` as the reply streams, then one `result` (done, off or failed), or one `error`",
    },
    400: json(ErrorBody, "Invalid message"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "The conversation is at a cap: start over"),
  },
});

const chatClearRoute = createRoute({
  security: [{ bearer: [] }],
  method: "delete",
  path: "/api/projects/{projectId}/brief/chat",
  request: { params: ProjectParams },
  responses: {
    204: { description: "The conversation is gone; the draft stays" },
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

/** The brief chat's routes (AI-421, ADR-0172); MCP `brief_chat` reaches the same service. */
export function registerBriefChatRoutes(app: OpenAPIHono<AuthEnv>, chat: BriefChatService): void {
  app.openapi(chatViewRoute, async (c) =>
    c.json(await chat.view(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(chatClearRoute, async (c) => {
    await chat.clear(c.req.valid("param").projectId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(chatTurnRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await chat.check(projectId, actor, message);
    return streamChatTurn(c, "brief-chat", (onEvent) =>
      chat.turn(projectId, actor, message, onEvent),
    ) as never;
  });
}

export function registerBriefRoutes(
  app: OpenAPIHono<AuthEnv>,
  brief: BriefService,
  runs: Pick<RunService, "requestProjectTask">,
): void {
  app.openapi(draftRoute, async (c) =>
    c.json(
      {
        draft: await brief.draft(c.req.valid("param").projectId, actorOf(c.get("identity"))),
      },
      200,
    ),
  );
  app.openapi(draftTaskRoute, async (c) => {
    const { notes, feedback } = c.req.valid("json");
    return c.json(
      await runs.requestProjectTask(
        c.req.valid("param").projectId,
        "draft-brief",
        { notes, feedback: feedback ?? null },
        actorOf(c.get("identity")),
      ),
      201,
    );
  });
  app.openapi(currentRoute, async (c) =>
    c.json(await brief.current(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(editRoute, async (c) => {
    const result = await brief.edit(
      c.req.valid("param").projectId,
      c.req.valid("json"),
      actorOf(c.get("identity")),
    );
    return result.status === "opened" ? c.json(result, 201) : c.json(result, 200);
  });
  app.openapi(statusRoute, async (c) =>
    c.json(await brief.status(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(submitRoute, async (c) => {
    const result = await brief.submit(
      c.req.valid("param").projectId,
      c.req.valid("json"),
      actorOf(c.get("identity")),
    );
    return result.status === "opened" ? c.json(result, 201) : c.json(result, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerBriefRoutes(app, s.brief, s.runs);
  registerBriefChatRoutes(app, s.briefChat);
  registerBriefQuestionRoutes(app, s.briefQuestions);
};
