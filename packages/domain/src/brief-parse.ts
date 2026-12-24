import type { BriefFound } from "@andy/contracts";
import { DESIGN_NOT_STATED, renderBrief } from "./brief-render";
import { briefSection } from "./brief-context";

/**
 * Reads `docs/product/brief.md` back into its answers (AI-484), to pre-fill the Brief page's edit
 * form: the inverse of `renderBrief`. Lenient: a hand-edited brief gives whatever answers it
 * still holds in the template's shape, and `exact` says whether saving it unchanged would render
 * the same file. The text is untrusted repo data, never instructions.
 */
export function parseBrief(markdown: string): { answers: BriefFound; exact: boolean } {
  const text = markdown.replace(/\r\n/g, "\n");
  const answers: BriefFound = {};
  const set = <K extends keyof BriefFound>(field: K, value: BriefFound[K] | undefined) => {
    if (value === undefined) return;
    if (typeof value === "string" && value === "") return;
    answers[field] = value;
  };

  set("projectName", unescape(/^# Project brief — (.+)$/m.exec(text)?.[1]?.trim() ?? ""));

  const idea = paragraphs(briefSection(text, "Idea"));
  set("idea", idea[0]);
  set("problem", idea.slice(1).join(" ") || undefined);

  const users = briefSection(text, "Users and business") ?? "";
  set("users", labelled(users, "Users"));
  set("business", labelled(users, "Business"));

  set("vision", paragraphs(briefSection(text, "Vision")).join(" ") || undefined);

  const goals = briefSection(text, "Goals and non-goals");
  if (goals !== null) {
    const [goalPart, nonGoalPart = ""] = goals.split(/^Non-goals:.*$/m);
    const goalItems = items(goalPart ?? "", /^\d+\.\s+(.*)$/);
    if (goalItems.length > 0) set("goals", goalItems);
    set("nonGoals", items(nonGoalPart, /^-\s+(.*)$/));
  }

  const arch = briefSection(text, "Architectural expectations") ?? "";
  set("stack", labelled(arch, "Stack"));
  set("cloud", labelled(arch, "Cloud"));
  set("environments", labelled(arch, "Environments"));
  set("constraints", labelled(arch, "Constraints"));
  set("qualityBar", labelled(arch, "Quality bar"));
  const design = labelled(arch, "Design");
  if (design !== DESIGN_NOT_STATED) set("design", design);

  const open = briefSection(text, "Open questions");
  if (open !== null) set("openQuestions", items(open, /^-\s+(.*)$/));

  const future = briefSection(text, "Future ideas");
  if (future !== null) set("futureIdeas", items(future, /^-\s+(.*)$/));

  return { answers, exact: rendersSame(answers, text) };
}

/** `plainAnswer` escapes a leading `#`; the form shows the answer as typed. */
function unescape(line: string): string {
  return line.startsWith("\\#") ? line.slice(1) : line;
}

function paragraphs(body: string | null): string[] {
  if (!body) return [];
  return body
    .split(/\n\s*\n/)
    .map((p) => unescape(p.replace(/\s+/g, " ").trim()))
    .filter((p) => p !== "");
}

/** The text after `- **<label>:**` on its line; undefined when the line is missing. */
function labelled(body: string, label: string): string | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = new RegExp(`^-\\s+\\*\\*${escaped}:\\*\\*\\s*(.*)$`, "m").exec(body)?.[1];
  return line === undefined ? undefined : unescape(line.trim());
}

function items(body: string, pattern: RegExp): string[] {
  return body
    .split("\n")
    .map((l) => pattern.exec(l.trim())?.[1]?.trim())
    .filter((i): i is string => i !== undefined && i !== "")
    .map(unescape);
}

/** Whether the found answers render back to this very file (a brief the template wrote). */
function rendersSame(answers: BriefFound, text: string): boolean {
  const { projectName, idea, problem, users, business, vision, goals } = answers;
  const { stack, cloud, environments, constraints, qualityBar } = answers;
  const required = [projectName, idea, problem, users, business, vision, stack, cloud];
  if (required.some((v) => v === undefined) || !goals) return false;
  if ([environments, constraints, qualityBar].some((v) => v === undefined)) return false;
  const rendered = renderBrief({
    projectName: projectName!,
    idea: idea!,
    problem: problem!,
    users: users!,
    business: business!,
    vision: vision!,
    goals,
    nonGoals: answers.nonGoals ?? [],
    stack: stack!,
    cloud: cloud!,
    environments: environments!,
    constraints: constraints!,
    qualityBar: qualityBar!,
    ...(answers.design ? { design: answers.design } : {}),
    openQuestions: answers.openQuestions ?? [],
    ...(answers.futureIdeas?.length ? { futureIdeas: answers.futureIdeas } : {}),
  });
  return rendered.ok && rendered.markdown === text;
}
