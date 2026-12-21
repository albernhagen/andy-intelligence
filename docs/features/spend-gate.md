# Spend gate

An agent task on a paid (`pay_per_use`) route starts only if every cap holds: per task, project and global, daily and monthly. Subscription routes reserve nothing. No model has a price yet, so no paid task starts.

**How it works:** at dispatch, the task reserves its per-task cap in the spend ledger, and its budget goes to the executor. A report settles the entry at the actual cost, or keeps the full reservation when usage is missing. A task that never got its instructions releases its reservation. Anything unknown stops the task: no price, unreadable caps or ledger, or a ledger error. Then dispatch reads `spend_cap`. A replayed report or the run's watchdog check closes a reservation that a crash left open. The local runner can't enforce a budget yet, so it never runs a paid task.

**How to use:** nothing to do: it runs on its own before each paid agent task. A refused start shows "Nothing new starts: a paid agent task would pass a spend cap, or its cost is unknown." on the project; logs carry `component: "spend-gate"`.
