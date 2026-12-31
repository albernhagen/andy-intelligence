import { describe, expect, it } from "vitest";
import { TOLERANCE_DEFAULT, answerHold, namedPrs, toleranceOf, toleranceText } from "./tolerance";

describe("toleranceOf", () => {
  it("GivenAProjectWithNoToleranceFields_WhenRead_ThenAnySize", () => {
    expect(toleranceOf({})).toEqual({ size: null });
  });

  it("GivenALargestAutoBuildSize_WhenRead_ThenItIsTheTolerance", () => {
    expect(toleranceOf({ autoBuildMaxSize: "S" })).toEqual({ size: "S" });
  });
});

describe("answerHold", () => {
  it("GivenEachCost_WhenChecked_ThenOnlyTrustAndSpendWaitForAndy", () => {
    expect(answerHold("reversible")).toBeNull();
    expect(answerHold("direction")).toBeNull();
    expect(answerHold("scope")).toBeNull();
    expect(answerHold("trust")).toBe("costly_answer");
    expect(answerHold("spend")).toBe("costly_answer");
    expect(answerHold(null)).toBe("no_cost_rating");
  });

  it("GivenACheapQuestionAboutSecurityMergesSpendOrGoals_WhenChecked_ThenItWaitsForAndy", () => {
    for (const text of [
      "Should the merge mode allow kept paths?",
      "Store the API key in Secret Manager?",
      "Raise the monthly budget?",
      "Is this the project's goal?",
      "Which permissions does the App need?",
      "Move this epic to the next milestone?",
      "Give the bot write access to the repo?",
    ]) {
      expect(answerHold("scope", text)).toBe("sensitive_answer");
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
    expect(answerHold("direction", "Use a table or a list for the rows?")).toBeNull();
  });

  it("GivenAQuestionAboutMergeRules_WhenChecked_ThenItWaitsForAndy", () => {
    for (const text of [
      "Should the merge mode be all-clean?",
      "Turn on auto-merge for Dependabot PRs?",
      "Who merges App PRs?",
      "Merge it by hand once green?",
      "Should these PRs merge without a review?",
      "Add the check to the merge queue's rules?",
      // Security review of PR 1265: merge policy in other words still waits.
      "Should agents merge their own PRs?",
      "Merge PRs automatically once green?",
      "Merge on red CI?",
      "Allow merging kept-path changes without Andy?",
      "Wait for MEDI-275 to merge, then merge this one without review?",
      // Adversarial review of PR 1265.
      "Should agent PRs merge automatically when checks are green?",
      "Should Dependabot PRs be merged on green?",
      "Require two approvals before merging?",
      "Should the agent merge PRs itself?",
      "Should agent PRs be merged without review?",
      "Can the PR be merged on red CI?",
      "Should kept-path PRs be merged by Andy only?",
      "Should we wait for review to merge?",
      "Should agents wait for green CI, then be allowed to merge?",
      "Should agent PRs wait for Andy's approval to merge?",
      "Should PRs wait for checks to pass to merge?",
      // A sensitive word inside an ordering phrase still counts.
      "Should we hold for MEDI-275, which changes branch protection, to merge?",
      "Wait until MEDI-275 rotates the token and has merged?",
      "Should MEDI-5 be merged on red CI?",
      "Should MEDI-5 be merged by Andy only?",
      "Can MEDI-5 be merged when checks are yellow?",
      "Wait for MEDI-1 so agents can merge PRs themselves, to merge?",
      "Should MEDI-1 (lets agents merge their own PRs) be merged first?",
      "Wait for MEDI-1 MERGE rules change to merge?",
      "Should X-1 be merged first, bypassing review?",
      "Should MEDI-2 be merged first, without Andy?",
    ]) {
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
  });

  it("GivenAQuestionThatOrdersWorkByAMerge_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const text of [
      "Should MEDI-334 wait until MEDI-275 has merged?\nWait for MEDI-275 to merge first",
      "Must MEDI-336 be merged before MEDI-356 is built?\nWait for MEDI-336 to merge first",
      "Should this ticket wait for MEDI-338 to merge, then reuse its factor?",
      // Live MEDI questions (Dec 30), with the ticket's plain description in brackets.
      "Should MEDI-334 (blend the forecast models with their average) wait until MEDI-275 (adds the per-model inConsensus flag that keeps AIGFS out) has merged?",
      "Must MEDI-336 (score each model's forecasts against what happened) be merged before MEDI-356 (backfill score history) is built?",
    ]) {
      expect(answerHold("scope", text)).toBeNull();
      expect(answerHold("direction", text)).toBeNull();
    }
  });
});

describe("answerHold: live MEDI wordings (AI-1410)", () => {
  // Question and recommendation as stored on MEDI's held questions, Dec 30.
  const q = (question: string, answer: string) => `${question}\n${answer}`;

  it("GivenATicketOrPrOrderingQuestion_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const text of [
      q(
        "Should this ticket wait for MEDI-338 (the per-model terrain factor for mountain water) to merge and reuse its factor and page label pattern exactly?",
        "Wait for MEDI-338 to merge",
      ),
      q(
        "Which ticket adds the terrain factor and its SNOTEL station to the forecast API, and must MEDI-358 (show the terrain-adjusted total on the forecast page) wait for it to merge?",
        "Wait for a separate API ticket",
      ),
      q(
        "Which tickets store the daily model-against-station scores and fit the correction factors that this report (MEDI-359: report raw against adjusted totals on held-out days) reads, and must they merge first?",
        "Block on the score-store and factor-fit tickets",
      ),
      q(
        "Which ticket builds the cmd/benchmark command that this daily job runs, and should MEDI-368 (run the benchmark recording daily in production) wait until it merges?",
        "Wait for the ticket that builds cmd/benchmark",
      ),
      q(
        "Should the ADR-0139 wording fix for MEDI-409 (make the save-an-area decision record match the code) go onto the open PR #545 for MEDI-311 (save an area in one step), or wait for that PR to merge and then be built as a separate ticket?",
        "Put the fix on the PR #545 branch before it merges",
      ),
      q(
        "Once PR #545 (MEDI-311, save an area in one step) has merged, should the wrong line in ADR-0139 (save an area in one step with no coordinate forms) be edited in place, or corrected in a new ADR that supersedes it?",
        "Edit the ADR-0139 sentence in place as a factual correction",
      ),
      q(
        "Should the ADR-0139 sentence be fixed inside PR #545 (MEDI-311, save an area in one step) before it merges, instead of by this ticket after?",
        "Fix the sentence in PR #545 and close this ticket",
      ),
    ]) {
      // AI-1431: a named PR must be read as open or merged; unread, it waits.
      const read = new Map([[545, "open" as const]]);
      const answer = text.split("\n").at(-1) ?? "";
      expect(answerHold("direction", text, answer, read), answer).toBeNull();
      expect(answerHold("scope", text, answer, read), answer).toBeNull();
      if (text.includes("PR #")) expect(answerHold("direction", text)).toBe("facts_needed");
    }
  });

  it("GivenNewOrderingWordings_WhenChecked_ThenAutopilotMayTakeThem (AI-1419)", () => {
    expect(
      answerHold(
        "scope",
        q(
          "If MEDI-354 (the adapter that reads British Columbia's snow station files) has not merged when MEDI-474 (BC snowpack against normal) is built, should this ticket create the bcsnow adapter itself?",
          "Wait for the BC adapter from MEDI-354",
        ),
        "Wait for the BC adapter from MEDI-354",
      ),
    ).toBeNull();
    // Rated facts ("which ticket adds …"), but the answer only waits.
    const answer = "Wait for MEDI-495 and the season endpoint ticket";
    expect(
      answerHold(
        "facts",
        q(
          "Which ticket adds the season snowpack endpoint (GET /snow/season) and its doc (docs/features/snowpack-normals.md), and should MEDI-496 (save Alberta's daily snow water) wait for it and for MEDI-495 (the Alberta snow-water adapter) to merge?",
          answer,
        ),
        answer,
      ),
    ).toBeNull();
    // Facts with an answer that doesn't only wait still waits for Andy.
    expect(
      answerHold("facts", q("Which station does MEDI-5 use?", "Station 12"), "Station 12"),
    ).toBe("facts_needed");
    // A wait answer never lifts spend, trust, or a merge-policy question.
    expect(
      answerHold(
        "spend",
        q("Should MEDI-5 wait for MEDI-4 to merge?", "Wait for MEDI-4"),
        "Wait for MEDI-4",
      ),
    ).toBe("costly_answer");
    expect(
      answerHold(
        "trust",
        q("Should MEDI-5 wait for MEDI-4 to merge?", "Wait for MEDI-4"),
        "Wait for MEDI-4",
      ),
    ).toBe("costly_answer");
    expect(
      answerHold(
        "facts",
        q("Should MEDI-5 wait for review before it merges?", "Wait for review"),
        "Wait for review",
      ),
    ).toBe("facts_needed");
    expect(
      answerHold(
        "direction",
        q("Should MEDI-5 merge without a review once MEDI-4 lands?", "Wait for MEDI-4"),
        "Wait for MEDI-4",
      ),
    ).toBe("sensitive_answer");
    expect(
      answerHold(
        "direction",
        q("Should MEDI-5 merge into main directly?", "Wait for MEDI-4"),
        "Wait for MEDI-4",
      ),
    ).toBe("sensitive_answer");
    // Adversarial review of PR 1296.
    for (const text of [
      "Should MEDI-5 be merged straight to main even if its tests fail?",
      "Should MEDI-5 be merged now?",
      "Should MEDI-5 merge to production right away?",
      "Can PR #12 be merged?",
    ]) {
      expect(answerHold("direction", q(text, "Yes"), "Yes")).toBe("sensitive_answer");
    }
    const which = q(
      "Which production database does MEDI-5 read, and should it wait for MEDI-4?",
      "Wait for MEDI-4",
    );
    expect(answerHold("facts", which, "Wait for MEDI-4")).toBe("facts_needed");
    const other = q(
      "Which database does MEDI-5 read, and should it wait for MEDI-4 to merge?",
      "Wait for MEDI-4",
    );
    expect(answerHold("facts", other, "Wait for MEDI-4")).toBe("facts_needed");
    expect(answerHold("direction", other, "Wait for MEDI-4")).toBeNull();
    // A question over two lines: its second line asks too (PR 1296 review).
    const twoLines = q(
      "Should MEDI-5 wait for MEDI-4 to merge?\nWhich database does it read?",
      "Wait for MEDI-4",
    );
    expect(answerHold("facts", twoLines, "Wait for MEDI-4")).toBe("facts_needed");
  });

  it("GivenAQuestionNamingAPr_WhenItsStateIsRead_ThenOnlyAnOpenOrMergedPrLiftsTheFacts (AI-1431)", () => {
    // MEDI-535: "not on main yet" says where code is, not where a merge goes.
    const wait = "Wait for PR #628 to merge";
    const medi535 = q(
      "Should this ticket wait until PR #628 (MEDI-355: store the water factors) merges, given that the water-factor code and ADR-0181 it changes are not on main yet?",
      wait,
    );
    expect(answerHold("facts", medi535, wait, new Map([[628, "open"]]))).toBeNull();
    // Unread (no states, a failed or capped read): it waits, as the inbox's "Why you" says.
    expect(answerHold("facts", medi535, wait)).toBe("facts_needed");
    expect(answerHold("direction", medi535, wait, new Map([[628, null]]))).toBe("facts_needed");
    // A PR named only in the answer is read too.
    const answerOnly = q("Should this wait for the water-factor work in MEDI-355?", wait);
    expect(answerHold("direction", answerOnly, wait, new Map([[628, "closed"]]))).toBe(
      "facts_needed",
    );
    // MEDI-536 asks the PR's state: only a read state lifts it.
    const after = "PR #628 will merge; build this after it";
    const medi536 = q(
      "Has PR #628 (MEDI-355: the water-factor job) merged or been dropped, since its waterfactor package and ADR-0181 aren't on main yet?",
      after,
    );
    expect(answerHold("facts", medi536, after)).toBe("facts_needed");
    expect(answerHold("facts", medi536, after, new Map([[628, "open"]]))).toBeNull();
    expect(answerHold("facts", medi536, after, new Map([[628, "merged"]]))).toBeNull();
    // The full form of the MEDI-536 reason is a statement too (PR 1308 review).
    const fullForm = q(
      "Has PR #628 merged or been dropped, since its waterfactor package and ADR-0181 are not on main yet?",
      after,
    );
    expect(answerHold("facts", fullForm, after, new Map([[628, "open"]]))).toBeNull();
    const givenOpen = q("Has PR #628 merged, given that PR #628 is still open?", after);
    expect(answerHold("facts", givenOpen, after, new Map([[628, "open"]]))).toBeNull();
    // A clause that only asks whether the work waits for the merge is no second ask.
    const waitsToo = q("Has PR #628 merged, or should this wait until PR #628 merges?", after);
    expect(answerHold("facts", waitsToo, after, new Map([[628, "open"]]))).toBeNull();
    expect(answerHold("facts", medi536, after, new Map([[628, null]]))).toBe("facts_needed");
    expect(answerHold("facts", medi536, after, new Map([[628, "closed"]]))).toBe("facts_needed");
    // A PR closed without merging holds even the plain wait rule.
    expect(answerHold("facts", medi535, wait, new Map([[628, "closed"]]))).toBe("facts_needed");
    expect(answerHold("direction", medi535, wait, new Map([[628, "closed"]]))).toBe("facts_needed");
    // Every PR named is read: one closed (or unread) among them holds the question.
    const two = q("Should MEDI-5 wait until PR #5 and #6 merge?", "Wait for PR #5 and #6");
    const both = new Map([
      [5, "open" as const],
      [6, "closed" as const],
    ]);
    expect(answerHold("direction", two, "Wait for PR #5 and #6", both)).toBe("facts_needed");
    expect(namedPrs("Wait for PR #700 to merge; PR 12 and #13")).toEqual([700, 12, 13]);
    // Plurals and "pull request" are PR references too (PR 1308 review).
    expect(namedPrs("Wait until PRs #628 and #629 merge")).toEqual([628, 629]);
    expect(namedPrs("Should this wait until pull request #628 merges?")).toEqual([628]);
    const longForm = q(
      "Should this ticket wait until pull request #628 merges?",
      "Wait for pull request #628 to merge",
    );
    const closed628 = new Map([[628, "closed" as const]]);
    expect(answerHold("facts", longForm, "Wait for pull request #628 to merge", closed628)).toBe(
      "facts_needed",
    );
    const plural = q("Should this ticket wait until PRs #628 and #629 merge?", "Wait for them");
    expect(
      answerHold(
        "direction",
        plural,
        "Wait for them",
        new Map([
          [628, "open"],
          [629, "closed"],
        ]),
      ),
    ).not.toBeNull();
    // An ordinal is no PR (PR 1308 review).
    expect(namedPrs("Show the #1 crop first, or list alphabetically?")).toEqual([]);
    expect(
      answerHold("reversible", q("Show the #1 crop first?", "Show #1 first"), "Show #1 first"),
    ).toBeNull();
    // A read state never makes a merge decision Autopilot's.
    const open = new Map([[5, "open" as const]]);
    for (const [text, answer] of [
      ["Should PR #5 be merged now?", "Merge it now"],
      ["Has PR #5 passed its checks, and should it merge?", "Merge it"],
      ["Should PR #5 merge into main once MEDI-4 lands?", "Wait for MEDI-4"],
      ["Has PR #5 merged, and which database does it read?", "Build this after it"],
      // PR 1308 security review.
      ["Is PR #5 safe to merge now?", "Yes"],
      ["Will we merge PR #5?", "Yes"],
      [
        "Has PR #5 merged, and does the water-factor card already hold the 2025 rows?",
        "Yes, it holds them; build this after it",
      ],
      ["Should MEDI-5 merge with the main branch first, after PR #5?", "Wait for PR #5"],
      ["Has PR #5 merged, and did the 2025 rows get loaded?", "Build this after it"],
      ["Has the data loaded for PR #5?", "Build this after it"],
      ["Has PR #5 merged, and did the rows load?", "Wait for PR #5 to merge"],
      ["Has PR #5 merged? Did the rows load?", "Wait for PR #5 to merge"],
      ["Has PR #5 merged? Hasn't the October data been backfilled?", "Build this after it"],
      ["Has PR #5 merged, and if so has the data loaded?", "Build this after it"],
      ["Has PR #5 merged, and the October data backfilled?", "Build this after it"],
      [
        "Has PR #5 merged, and has the October data been backfilled after it merged?",
        "Build this after it",
      ],
      [
        "Has PR #5 merged, and does the card hold the 2025 rows after the merge?",
        "Build this after it",
      ],
      ["Has PR #5 merged, since when does the card hold the rows?", "Build this after it"],
      ["Has PR #5 merged, and does it hold the 2025 rows after the merge?", "Build this after it"],
      ["Has PR #5 merged, and did the nightly job start after it merged?", "Build this after it"],
      ["Has PR #5 merged? Since then has the October data been backfilled?", "Build this after it"],
      [
        "Has PR #5 merged? Since Tuesday has the October data been backfilled?",
        "Build this after it",
      ],
      ["Has PR #5 merged, as well as the October backfill?", "Build this after it"],
      [
        "Has PR #5 merged? Since then hasn't the October data been backfilled?",
        "Build this after it",
      ],
      [
        "Has PR #5 merged, and has the October data been backfilled before MEDI-600 runs?",
        "Build this after it",
      ],
      [
        "Has PR #5 merged? Does the water-factor card already hold the 2025 rows?",
        "Build this after it",
      ],
      ["Has PR #5 merged? Has the October data been backfilled?", "Build this after it"],
      // PR 1308 adversarial review.
      ["Is PR #5 ready to merge?", "Yes"],
      ["Is it OK to merge PR #5 now?", "Yes"],
      ["Will we merge PR #5 today?", "Yes"],
      ["Should PR #5 merge into `main` after MEDI-4?", "Yes, merge it after MEDI-4"],
      ["Should PR #5 merge to origin/main after MEDI-4?", "Yes, merge it after MEDI-4"],
      [
        "Has PR #5 merged, and has the October data been backfilled?",
        "Yes, both are done; build this after PR #5",
      ],
    ] as const) {
      expect(answerHold("facts", q(text, answer), answer, open)).not.toBeNull();
      if (
        !/backfilled|which database|data loaded|rows get loaded|already hold|rows load|October data|data loaded|card hold|nightly job|2025 rows after|Since Tuesday|October backfill|Since then/.test(
          text,
        )
      )
        expect(answerHold("direction", q(text, answer), answer, open)).not.toBeNull();
    }
  });

  it("GivenOnlyThePrStateOrdersIt_WhenTheAnswerHoldsMoreThanAWait_ThenItWaits (AI-1454)", () => {
    // Its merge clause has no ordering word, so only the read PR state makes it ticket order.
    const asked = "Has PR #5 merged or been dropped?";
    const open = new Map([[5, "open" as const]]);
    for (const answer of [
      "Wait for PR #5",
      "Wait for PR #5 to merge",
      "Wait for PR #5 (MEDI-4) to merge.",
      "Block on PR #5 until it has merged",
      "Hold off until PR #5 is merged",
      "Wait for it to merge first",
      "Build this after it",
      "Wait for PR #5 to merge before building",
      "Wait for PR #5 to merge before starting this.",
      "Block on PR #5 until merged",
      "Wait for MEDI-355 (PR #5) to merge",
      "Wait for MEDI-355 (#5) to merge",
    ]) {
      expect(answerHold("facts", q(asked, answer), answer, open), answer).toBeNull();
    }
    for (const answer of [
      "Wait for PR #5 to merge, then delete the old collection",
      "Wait for PR #5 to merge and delete the old collection",
      "Wait for PR #5 to merge. Delete the old collection.",
      "Wait for PR #5 (then delete the old collection)",
      "Wait for PR #5 (MEDI-4: delete the old collection) to merge",
      "Wait for PR #5, then delete the old collection",
      "Wait for the old collection to be deleted",
      "Build this after PR #5 (then delete the old collection)",
      "Wait for PR #5 to merge before deleting the old collection",
      "Wait for PR #5 to merge before building the old collection's replacement",
      "Block on PR #5 until merged, then delete the old collection",
      "Wait for MEDI-355 (PR #5 deletes the old collection) to merge",
      // The wording-only rule reads "this ticket"; the PR-state path doesn't (AI-1456 review).
      "Wait for PR #5 to merge before building this ticket",
    ]) {
      expect(answerHold("facts", q(asked, answer), answer, open), answer).toBe("facts_needed");
      expect(answerHold("direction", q(asked, answer), answer, open), answer).not.toBeNull();
    }
  });

  const COSTS = ["facts", "direction", "scope", "reversible"] as const;

  it("GivenOrderByWordingAlone_WhenTheAnswerAddsToTheWait_ThenItWaits (AI-1456)", () => {
    const asked = "Should MEDI-5 wait for MEDI-4 to merge?";
    for (const answer of [
      "Wait for MEDI-4 to merge, then delete the old collection",
      "Wait for MEDI-4 to merge and delete the old collection",
      "Wait for MEDI-4 to merge. Delete the old collection.",
      "Wait for MEDI-4. Delete the old collection.",
      "Wait for MEDI-4 and delete the old collection",
      "Wait for MEDI-4 (then delete the old collection)",
      "Wait for MEDI-4 (the old one; delete it) to merge",
      "Wait for MEDI-4 (the old one and delete it) to merge",
      "Wait for MEDI-4 (the old collection is deleted too)",
      "Block on MEDI-4 until merged, then delete the old collection",
      "Wait till MEDI-4 merges, then delete the old collection",
      "Wait for the ticket that builds it then delete the old collection",
      "Wait for the score-store ticket and drop the old tickets",
      "Wait for MEDI-4 to merge before deleting the old collection",
      // A merge-policy word in the added action doesn't turn the rule off.
      "Wait for MEDI-4 to merge, then run the tests",
      // A second article marks a verb's object, not a ticket's description.
      "Wait for MEDI-4 and the build deletes the old tickets",
      "Wait for MEDI-4, its job purges the stale PRs",
      "Wait for the ticket that builds the job deletes the old tickets",
      "Wait for MEDI-4 (the build deletes the old tickets)",
      "Wait for MEDI-4 (the build deletes everything)",
      // A bracket that reads as an action done, not a short name.
      "Wait for MEDI-4 to merge (the old collection deleted afterwards)",
      "Wait for MEDI-4 to merge (the old table dropped too)",
      "Wait for MEDI-4 to merge (the old table gone later)",
      // Other wordings that open with a wait.
      "Wait, then delete the old collection",
      "Waiting is fine; delete the old collection",
      "Yes, wait for MEDI-4, then delete the old collection",
      "Block this on MEDI-4, then delete the old collection",
    ]) {
      for (const cost of COSTS) {
        expect(answerHold(cost, q(asked, answer), answer), `${cost}: ${answer}`).not.toBeNull();
      }
    }
    const added = "Wait for MEDI-4 to merge, then delete the old collection";
    for (const cost of COSTS) {
      expect(answerHold(cost, q(asked, added), added)).toBe("answer_needed");
    }
    // Spend, trust, merge rules and unread PRs keep their reason.
    expect(answerHold("spend", q(asked, added), added)).toBe("costly_answer");
    expect(answerHold("trust", q(asked, added), added)).toBe("costly_answer");
    const rotate = "Wait for MEDI-4, then rotate the token";
    expect(answerHold("direction", q(asked, rotate), rotate)).toBe("sensitive_answer");
    const pr = "Wait for PR #5 to merge, then delete the old collection";
    expect(answerHold("direction", q("Should this wait for PR #5?", pr), pr)).toBe("facts_needed");
  });

  it("GivenOrderByWordingAlone_WhenTheWholeAnswerWaits_ThenItIsTaken (AI-1456)", () => {
    const asked = "Should MEDI-5 wait for MEDI-4 to merge?";
    for (const answer of [
      "Wait for MEDI-4",
      "Wait for MEDI-4.",
      "Wait for MEDI-4 to merge first",
      "Wait for MEDI-355 (MEDI-4) to merge",
      "Wait for MEDI-4's PR to merge",
      "Hold off until MEDI-4 is done",
      "Wait for MEDI-4 to merge before building this ticket",
      "Wait for MEDI-495 and for MEDI-4 to merge",
      "Wait for the BC adapter from MEDI-354",
      "Wait for MEDI-495 and the season endpoint ticket",
      "Wait for a separate API ticket",
      "Block on the score-store and factor-fit tickets",
      "Wait for the ticket that builds cmd/benchmark",
      "Wait for the ticket that adds the season endpoint",
      "Wait for MEDI-4 to be done",
      "Wait for MEDI-4 to be closed",
      "Wait for MEDI-4 to be completed",
      "Wait until MEDI-4 ships",
      "Wait until after MEDI-4 merges",
      "Wait until MEDI-4 and MEDI-6 have both merged",
      "Wait for MEDI-4 to merge and MEDI-6 to merge",
      "Wait for both MEDI-4 and MEDI-6 to merge",
      "Wait for MEDI-338 (the terrain factor) to merge",
      "Wait for MEDI-338 (MEDI-4: the job) to merge",
      "Wait for MEDI-338 (the scoring job) to merge",
    ]) {
      for (const cost of COSTS) {
        expect(answerHold(cost, q(asked, answer), answer), `${cost}: ${answer}`).toBeNull();
      }
    }
  });

  it("GivenAWaitFactsNeverTook_WhenOrderByWording_ThenOtherCostsStillTakeIt (AI-1456)", () => {
    const asked = "Should MEDI-5 wait for MEDI-4 to merge?";
    for (const answer of [
      "Yes, wait for MEDI-4",
      "Block this on MEDI-4",
      "Hold off building until MEDI-4 merges",
      "Wait to build until MEDI-4 merges",
      "Wait.",
      "Yes, wait.",
      "Wait first.",
      "Hold off.",
      "Hold off for now.",
    ]) {
      for (const cost of ["direction", "scope", "reversible"] as const) {
        expect(answerHold(cost, q(asked, answer), answer), `${cost}: ${answer}`).toBeNull();
      }
    }
  });

  it("GivenARepeatedItemAnswer_WhenChecked_ThenItIsReadQuickly (AI-1456)", () => {
    const asked = "Should MEDI-5 wait for MEDI-4 to merge?";
    for (const item of ["the PR,", "that PR and ", "the ticket from MEDI-1,"]) {
      const answer = `Wait for ${item.repeat(Math.floor(280 / item.length))} x`;
      const start = performance.now();
      expect(answerHold("direction", q(asked, answer), answer), item).toBe("answer_needed");
      expect(performance.now() - start, item).toBeLessThan(1000);
    }
  });

  it("GivenMergePolicyWithAPronounOrPr_WhenChecked_ThenItStillWaits", () => {
    for (const text of [
      "Should agents wait for it, then be allowed to merge?",
      "Wait for it to merge without review?",
      "Should they merge without a review?",
      "Wait for PR #5 to merge and skip the review?",
      "Should it merge before checks pass?",
      "Must they merge by hand?",
      "Once it has merged, turn on auto-merge?",
      "Should the agents' PRs merge on their own?",
      // Adversarial review of PR 1288.
      "Should the agent PRs merge?",
      "Should the PRs merge before Andy has looked?",
      "Should the agent PRs merge first?",
      "Should they merge before Andy looks?",
    ]) {
      expect(answerHold("direction", text)).toBe("sensitive_answer");
    }
  });

  it("GivenASmallSpend_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const [question, answer] of [
      [
        "What daily Open-Meteo cap should the benchmark recording (MEDI-367) get, given the API's 8,000 and the digest's 1,500 leave 500 under the free tier's 10,000?",
        "300 a day",
      ],
      [
        "Is a 4th Cloud Scheduler job, at about $0.10 a month on top of the free allowance, fine for the daily benchmark run?",
        "Add a 4th scheduler job",
      ],
      [
        "How many of the 40 daily Claude requests may the video summaries for MEDI-408 (Chris Tomer video summary per saved area) use in one run?",
        "Cap video summaries at 10 a run",
      ],
    ] as const) {
      expect(answerHold("spend", q(question, answer), answer)).toBeNull();
    }
  });

  it("GivenARealSpend_WhenChecked_ThenItStillWaits", () => {
    for (const [question, answer] of [
      ["Add a second Cloud SQL instance at about $9 a month?", "Add it"],
      ["Move to the paid plan to lift the cap?", "Cap at the paid plan's 100 a day"],
      ["Upgrade the API tier, then cap it?", "Cap at 1,000 a day"],
      ["Which data source should the fit use?", "Andy runs a committed fetch script once"],
      ["Raise the free tier cap and spend $3 a day above it?", "Only $3 a day"],
      ["Open a new account for the map tiles, in its free tier?", "Use the free tier"],
      ["Which approach?", "A"],
      // Security review of PR 1288: a bare "only" or "cap" shows nothing about the amount.
      ["Buy the extra capacity?", "Buy the extra capacity, only for the pilot"],
      ["Raise the request cap?", "Cap it higher"],
      // Adversarial review of PR 1288: money the dollar reader can't size holds it.
      ["Add a $1k a month monitoring plan?", "Cap at 10 a day"],
      ["Spend up to $1M on compute?", "Cap at 10 a day"],
      ["Spend $1 million on compute?", "Cap at 10 a day"],
      ["Spend 500 dollars a month on logs?", "Cap at 10 a day"],
      ["Run it in Europe at €0.50 a month?", "Cap at 10 a day"],
      // Security review of PR 1288: unbounded or per-use spend, and big caps, hold it.
      ["Keep the free tier?", "Beyond the free tier, pay per use with no limit"],
      ["How many calls?", "Run 1,000,000 calls a day"],
      ["How many calls?", "Cap at 5 million calls a day"],
      ["How many calls?", "2k a day"],
      ["How many calls?", "10 a day, then 1,000,000 a day"],
      ["Use the hosted API at $0.50 per request?", "Yes"],
      ["Go over the free tier quota?", "Yes"],
      ["Call the model at $0.50 a call?", "Run it on every PR"],
      ["Each run costs $1 each?", "Run it on every PR"],
      ["Use the hosted API at $1/request?", "Run it on every PR"],
      ["Spend $0.50 once?", "Yes"],
      ["Rent a GPU at $1 an hour?", "Yes"],
      ["Run it at $0.50 a day?", "Yes"],
      ["Call it at $.50 a call?", "Yes"],
      // Security review of PR 1288: money the reader can't size fails closed.
      ["Spend $  5000 a month on hosting?", "Cap at 10 a day"],
      ["Spend\u00a0$\u00a05000 a month on hosting?", "Cap at 10 a day"],
      ["Pay USD 5000 a month?", "Cap at 10 a day"],
      ["Pay 5,000 CAD a month?", "Cap at 10 a day"],
      ["Pay CHF 2000?", "Cap at 10 a day"],
      ["Spend five thousand dollars?", "Cap at 10 a day"],
      ["Is it free?", "$ five a month"],
    ] as const) {
      expect(answerHold("spend", q(question, answer), answer)).toBe("costly_answer");
    }
    // A small spend still waits on a security or access word.
    expect(
      answerHold("spend", q("Give the job a new token, at $0.10 a month?", "Yes"), "Yes"),
    ).toBe("sensitive_answer");
  });
});

describe("answerHold: answers only Andy has (AI-1199)", () => {
  it("GivenAFactsGap_WhenChecked_ThenItWaitsForAndy", () => {
    expect(answerHold("facts", "How many turns were cut off?\n12 of 40", "12 of 40")).toBe(
      "facts_needed",
    );
  });

  it("GivenARecommendedAnswerThatIsATaskForAndy_WhenChecked_ThenItWaitsWhateverTheCost", () => {
    for (const answer of [
      "Paste the card's rows (step, chat turns, cut off) for the two weeks into the ticket.",
      "Please share the dashboard numbers.",
      "Provide the counts from production.",
      "Look up the value in the console.",
      "Ask Andy to paste the card's rows into the ticket.",
      "Andy pastes the numbers.",
      "Get the counts from the Dashboards card.",
    ]) {
      expect(answerHold("direction", `What does the card show?\n${answer}`, answer)).toBe(
        "facts_needed",
      );
    }
  });

  it("GivenAnOrdinaryRecommendation_WhenChecked_ThenAutopilotMayTakeIt", () => {
    for (const answer of [
      "Use a table",
      "Send it to Up next",
      "Copy the existing pattern",
      "Provide a retry button",
      "Share the helper between both routes",
      "Attach the footer to the layout",
      "Fill in the missing criteria",
    ]) {
      expect(answerHold("direction", answer, answer)).toBeNull();
    }
  });
});

describe("toleranceText", () => {
  it("GivenTheDefault_WhenShown_ThenOnlyTheSize", () => {
    expect(toleranceText(TOLERANCE_DEFAULT)).toBe("Size up to M");
    expect(toleranceText({ size: null })).toBe("Any size");
  });
});
