# Scorer grades

**How good are everyday agent tasks?** (AI-1256, AI-1257, ADR-0606.) A sample of agent tasks is graded by scorers: rubric docs a cheap model applies to a task's work right after it ends. The grades are stored on the run; failed ones feed [Find repeated problems](config-proposals.md) (AI-1259).

**How it works:** when a task starts, the platform rolls against its project's sample rate (25% unless set) and, under a cap of 20 graded tasks per project a day, lists the scorers for its step. The list reaches the executor in the task's context. After the agent, the executor makes one no-tools call per scorer and adds the grades to the run report; only the grades leave the job.

**How to use:** nothing to do: sampling is on by default. A project's rate is the `scorerSampleRate` field on its record (0 to 100). It isn't yet among the settings a person can change (Settings page, API, MCP): until then every project uses 25%.

## Product

- **Scorers.** `code_quality` (build and fix tasks), `efficiency` and `procedure_compliance` (every step). Each rubric is in `platform/procedures/scorers/` and lists its labels and pass mark.
- **Grade.** A label, a score from 0 to 1, the rubric's pass mark, passed, and reasoning of at most 500 characters.
- **Cap.** Past 20 tasks with scorers in 24 hours, a sampled task gets none and its run records `capped`.
- **Repeated failures.** 3 tasks of one step failing the same scorer in 30 days become a repeated problem for the next Improve run, with up to 3 of the grades' reasoning as plain-text examples (one line, 200 characters each). Turning them into procedure changes is out of scope.
- **No grade.** A grader that fails, times out or returns a bad grade gives none: its scorer is missing from the run's grades and the job log has a warning. The task's own result is never changed. Projects billed by API key get no grades for now (subscription only, as the eval judge).

## Architecture

- Contracts (`entities/scorers.ts`): `ScorerGrade`, `ScorerSampling`, `ScorerSampleRate`, `Run.scorerSampling` and `Run.scorerGrades`; `Project.scorerSampleRate` (`dispatch-caps.ts`); `RunContextResponse.scorers` and `RunReportRequest.scorerGrades` (`run-callbacks.ts`).
- Domain (`runs/scorer-sampling.ts`): `decideScorerSampling` (the rate and the cap), `scorersForStep`, `scorerGradesOf` (a report's grades, read leniently; only the run's own scorers kept). The run service decides at the first context call and stores the decision, so a repeated call can't roll again. Eval tasks are never sampled.
- Context (AI-1257): `RunContextResponse.scorerModel`, the project's first cheap-tier subscription route on Claude Code (as the eval judge's), set only when the run has scorers.
- Executor (`claude-executor.yml`, `scripts/executor-scorers.mjs`): the context job checks and outputs the scorers and model. After the report, `Prepare the scorers` resets the workspace to its clean commit and builds one prompt per scorer: the rubric (platform checkout of main), the step, the step's procedure (procedure compliance) or the diff (code quality), the result, and a digest of the execution log (one line per text, call or output), capped at 110,000 bytes to fit one environment variable. One `claude-code-action` step per scorer: `--model` the scorer model, `--max-turns 2`, a schema of label, score and reasoning, every tool disallowed, 3 minutes. `Add the scorer grades` reads each grader's execution file, clamps the score to 0 to 1, caps label and reasoning, sets the pass mark from the rubric and `passed`, and adds `scorerGrades` to the report. Every step continues on error; the agent job has 10 more minutes for them.
- Caps (ADR-0191): one count per sampled start: the project's active tasks and at most 200 ended in the last 24 hours. A cut or failed read counts as the cap reached.
