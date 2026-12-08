import type { SummaryWriter } from "@andy/domain";
import type { ChatService } from "./chat-service";

/**
 * The weekly summary's chat turn (AI-593, ADR-0230): `SystemReviewSummaryService` (domain) writes
 * through this, one capped turn on the project's `summary-chat` route through the chat gateway
 * (run, spend reservation, settle; ADR-0171). Nobody waits on it, so nothing streams.
 */
export function chatSummaryWriter(chat: Pick<ChatService, "status" | "turn">): SummaryWriter {
  return {
    status: (projectId) => chat.status(projectId, "summary-chat"),
    async turn(call) {
      const turn = await chat.turn({
        projectId: call.projectId,
        step: "summary-chat",
        system: call.system,
        messages: call.messages,
        fetchHosts: [],
        maxOutputTokens: call.maxOutputTokens,
        maxFetches: 0,
        maxMicroUsd: call.maxMicroUsd,
        outputTool: call.outputTool,
        onEvent: () => {},
      });
      if (turn.kind === "off") return turn;
      if (turn.kind === "failed")
        return { kind: "failed", runId: turn.run.id, reason: turn.reason };
      if (turn.stop === "paused" || turn.stop === "refused") {
        return { kind: "failed", runId: turn.run.id, reason: `the turn stopped: ${turn.stop}` };
      }
      return {
        kind: "done",
        runId: turn.run.id,
        toolInput: turn.toolInput,
        cutOff: turn.stop === "max_tokens",
      };
    },
  };
}
