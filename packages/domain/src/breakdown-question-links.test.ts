import { describe, expect, it } from "vitest";
import {
  breakdownQuestionPlacement,
  breakdownQuestionTickets,
  ticketMentions,
} from "./breakdown-question-links";

// The titles and question lines of MEDI-2's draft (Dec 4 2026), which numbered tickets from 0.
const titles = [
  "Run the Go API in Docker Compose with a healthcheck",
  "Remove the committed API binary and stray IDE files",
  "Configure the API from MEDI_ env vars and send a User-Agent on every outbound call",
  "Scaffold the Next.js web app in the pnpm workspace, replacing the stub src/",
  "Show a typed lat/lon's location, elevation and time zone on localhost:3000",
  "Run Go format, vet, tests and build in CI and lefthook",
  "Add the Firebase Auth and Firestore emulators to Docker Compose",
  "Add Mailpit to Docker Compose for local email",
  "Bring the existing Go code up to the repo's quality rules",
  "Document the local stack: README, runbook, ADR, overview and threat model",
];
const lines = [
  'For ticket 8 (Bring the existing Go code up to the repo\'s quality rules), how far should "pass all checks and quality expectations" go?',
  "Where should the Next.js app live (tickets 3 Scaffold the Next.js app and 4 Show a typed lat/lon's location)?",
  "Should the web app call the Go API from the Next.js server or from the browser (ticket 4 Show a typed lat/lon's location)?",
  "Should Go checks gate merges through the existing `check` job or as a new required check (ticket 5 Run Go format, vet, tests and build in CI)?",
  "How should the Firebase emulators image be sourced (ticket 6 Add the Firebase Auth and Firestore emulators)?",
  "What User-Agent should the API send to NWS and other providers by default (ticket 2 Configure the API from MEDI_ env vars)?",
  "Should CI also run golangci-lint for the Go code (tickets 5 Run Go format, vet, tests and build and 8 Bring the existing Go code up)?",
];

const proposal = (questionLines: string[], ticketTitles = titles, context = "") => ({
  tickets: ticketTitles.map((title) => ({ title })),
  questions: questionLines.map((question) => ({ question, context })),
});
type Arg = Parameters<typeof breakdownQuestionTickets>[0];
const links = (p: ReturnType<typeof proposal>) => breakdownQuestionTickets(p as unknown as Arg);

describe("ticketMentions", () => {
  it("reads one number and the title start after it", () => {
    expect(ticketMentions("For ticket 8 (Bring the code up), how far?")).toEqual([
      { n: 8, after: "Bring the code up), how far", listed: false },
    ]);
  });

  it("reads later numbers after 'tickets' joined by and, commas or &", () => {
    expect(ticketMentions("(tickets 3 Scaffold it, 4 Show it and 6 & 7)").map((m) => m.n)).toEqual([
      3, 4, 6, 7,
    ]);
  });

  it("reads the prompt's form: each number with its title in parentheses", () => {
    expect(
      ticketMentions("Where (tickets 3 (Scaffold the web app) and 4 (Show the page))?"),
    ).toEqual([
      { n: 3, after: "Scaffold the web app) ", listed: false },
      { n: 4, after: "Show the page)", listed: true },
    ]);
  });

  it("reads #N and stops at the clause's end", () => {
    expect(ticketMentions("Does #2 need it? Then 5 more.").map((m) => m.n)).toEqual([2]);
  });

  it("finds nothing in a line that names no ticket", () => {
    expect(ticketMentions("Which database, and 3 regions?")).toEqual([]);
  });
});

describe("breakdownQuestionTickets", () => {
  it("links MEDI-2's 0-based questions to the tickets their titles name", () => {
    expect(links(proposal(lines))).toEqual([[8], [3, 4], [4], [5], [6], [2], [5, 8]]);
  });

  it("links 1-based numbers by title too", () => {
    expect(links(proposal(["Where does it live (ticket 4 Scaffold the Next.js app)?"]))).toEqual([
      [3],
    ]);
  });

  it("follows the draft's convention for a number with no title, else the page's", () => {
    // The first line shows the draft counts from 0, so the bare "ticket 2" is index 2.
    expect(
      links(proposal(["For ticket 8 (Bring the existing Go code up)?", "What about ticket 2?"])),
    ).toEqual([[8], [2]]);
    // Nothing to go by: numbered as the page shows them, from 1.
    expect(links(proposal(["What about ticket 2?"]))).toEqual([[1]]);
  });

  it("reads 0 as 0-based and the last number as 1-based", () => {
    expect(links(proposal(["Ticket 0?", "Ticket 10?"]))).toEqual([[0], [9]]);
  });

  it("ignores a later number in prose that starts like no title", () => {
    expect(
      links(
        proposal(
          [
            "Page on-call (ticket 2 Alert when a backup fails, or 5 minutes)?",
            "Rate (ticket 2 Alert on failure, 100 requests)?",
            "Order (tickets 3, 4 and 5)?",
          ],
          ["Restore a backup", "Alert on a failed backup", "Log it", "Graph it", "Page it"],
        ),
      ),
    ).toEqual([[1], [1], [2, 3, 4]]);
  });

  it("links by title when the number is wrong, and to nothing when prose follows it (AI-568)", () => {
    expect(
      links(
        proposal([
          // 4 is "Show…" (0-based) or "Scaffold…" (1-based); the title names ticket 7, Mailpit.
          "Which port (ticket 4 Add Mailpit to Docker Compose)?",
          "Does ticket 5 minutes of downtime matter?",
          "Should ticket 3 also cover it?",
        ]),
      ),
    ).toEqual([[7], [], []]);
  });

  it("drops numbers outside the draft and reads the context when the line names none", () => {
    expect(links(proposal(["Ticket 40?"]))).toEqual([[]]);
    expect(links(proposal(["Which port?"], titles, "Ticket 7 (Add Mailpit) needs one."))).toEqual([
      [7],
    ]);
  });
});

describe("breakdownQuestionPlacement", () => {
  it("puts a question under its first ticket, or the whole epic when it names none", () => {
    expect(
      breakdownQuestionPlacement(proposal([lines[6] ?? "", "Which region?"]) as unknown as Arg),
    ).toEqual([
      { home: 5, others: [8] },
      { home: null, others: [] },
    ]);
  });
});
