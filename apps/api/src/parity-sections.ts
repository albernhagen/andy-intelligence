import type { ParityEntry } from "./parity";

/**
 * The Product and Architecture pages' entries of the parity registry (`parity.ts`, AI-300): the
 * section read (AI-738), edits in place (AI-740) and Ask for changes (AI-742).
 */

const P = "/api/projects/:projectId";

export const SECTION_PARITY: readonly ParityEntry[] = [
  {
    action: "Product and architecture sections: read a page (AI-738), first fill (AI-741)",
    routes: [`GET ${P}/sections/:page`, `POST ${P}/first-fill`],
    tools: ["read_sections", "start_first_fill"],
  },
  {
    action:
      "Product and architecture sections: edit in place, list, discard, send as a docs PR (AI-740)",
    routes: [
      `GET ${P}/section-changes`,
      `PUT ${P}/section-changes/:sectionId`,
      `DELETE ${P}/section-changes/:sectionId`,
      `POST ${P}/section-changes/send`,
    ],
    tools: [
      "list_section_changes",
      "edit_section",
      "discard_section_change",
      "send_section_changes",
    ],
  },
  {
    action: "Ask for changes: send, read, keep or discard a proposed edit, start over (AI-742)",
    routes: [
      `GET ${P}/ask`,
      `POST ${P}/ask`,
      `DELETE ${P}/ask`,
      `POST ${P}/ask/proposals/:proposalId`,
    ],
    tools: ["ask_for_changes", "ask_for_changes_settle", "ask_for_changes_reset"],
    note: "The web streams the reply; ask_for_changes returns it whole.",
  },
  {
    action:
      "Chat with Andy Intelligence: send, read, start over, per anchor (AI-645); Confirm or Dismiss a proposed action (AI-646)",
    routes: [
      `GET ${P}/chat`,
      `POST ${P}/chat`,
      `DELETE ${P}/chat`,
      `POST ${P}/chat/proposals/:proposalId`,
    ],
    tools: ["chat", "chat_history", "chat_reset", "chat_confirm"],
    note: "The web streams the reply; chat returns it whole.",
  },
];
