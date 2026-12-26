# Scorer grades

**How good are everyday agent tasks?** (AI-1256, ADR-0606.) A sample of agent tasks is marked for grading by scorers: rubric docs a model will apply to a task's work after it ends. This first step decides which tasks are sampled and defines a grade; nothing grades yet.

**How it works:** when a task starts, the platform rolls against its project's sample rate (25% unless set) and, under a cap of 20 graded tasks per project a day, lists the scorers for its step. The list reaches the executor in the task's context.

**How to use:** nothing to do: sampling is on by default. A project's rate is the `scorerSampleRate` field on its record (0 to 100). It isn't yet among the settings a person can change (Settings page, API, MCP): until then every project uses 25%.

## Product

- **Scorers.** `code_quality` (build and fix tasks), `efficiency` and `procedure_compliance` (every step). Each rubric is in `platform/procedures/scorers/` and lists its labels and pass mark.
- **Grade.** A label, a score from 0 to 1, the rubric's pass mark, passed, and reasoning of at most 500 characters.
- **Cap.** Past 20 tasks with scorers in 24 hours, a sampled task gets none and its run records `capped`.

## Architecture

- Contracts (`entities/scorers.ts`): `ScorerGrade`, `ScorerSampling`, `ScorerSampleRate`, `Run.scorerSampling` and `Run.scorerGrades`; `Project.scorerSampleRate` (`dispatch-caps.ts`); `RunContextResponse.scorers` and `RunReportRequest.scorerGrades` (`run-callbacks.ts`).
- Domain (`runs/scorer-sampling.ts`): `decideScorerSampling` (the rate and the cap), `scorersForStep`, `scorerGradesOf` (a report's grades, read leniently; only the run's own scorers kept). The run service decides at the first context call and stores the decision, so a repeated call can't roll again. Eval tasks are never sampled.
- Caps (ADR-0191): one count per sampled start: the project's active tasks and at most 200 ended in the last 24 hours. A cut or failed read counts as the cap reached.
