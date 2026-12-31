/**
 * A docs PR's branch (AI-740): `docs/<project id>-<when>-<random>`, or for one Autopilot sent
 * (AI-1415, ADR-0709) `docs/<project id>-autopilot-<when>-<random>`. The merge check reads the
 * second as always Andy's merge, so the name, which only the App writes, is the mark.
 */

/** Every docs PR's branch starts with this; at most one is open per project. */
export const docsBranchPrefix = (projectId: string): string => `docs/${projectId}-`;

/** Every docs PR Autopilot opens starts with this. */
export const autopilotDocsPrefix = (projectId: string): string =>
  `${docsBranchPrefix(projectId)}autopilot-`;

/** Whether the head branch is a docs PR Autopilot opened. A project id holds no dash. */
export const isAutopilotDocsBranch = (headRef: string): boolean =>
  /^docs\/[a-z][a-z0-9]*-autopilot-/.test(headRef);
