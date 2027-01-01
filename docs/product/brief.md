# Project brief — andy-intelligence

The product and domain context agents read (ADR-0053: Project brief). Written by the onboarding interview (`platform/procedures/onboard.md`); change it through a PR.

## Idea

A personal control plane for agentic software development across Andy's side projects: ideas become refined tickets, agents build them under cost and quota caps, agents review every PR, and each project's merge mode decides which PRs merge without Andy reading them. Enterprise-shaped (durable state, policy, least privilege, audit, contract-first) but sized for one person. Detail: ARCHITECTURE §1–3.

Andy's bottleneck is keyboard time, not ideas. So the platform does the operating and he opens it to decide: he answers questions, clears the Needs-you inbox (what waits for him) and merges what only he may merge.

## Users and business

- **Users:** Andy is the only user: a staff software engineer building mostly public web apps, APIs and mobile apps. The platform is sized for 10 projects, with only a couple worked hard at once (Andy, 2026-12-31).
- **Business:** No revenue intent today. A friend may self-host later (ADR-0032: Deployment modes and a standalone devkit) and commercialization is a possibility, not a plan: keep ports and deployment portability, but build nothing multi-tenant.

## Vision

In about a year, Andy's side projects run in production with little keyboard time, through a pipeline he trusts end to end. Agent tasks refine, plan and build tickets. Autopilot, the top Autonomy level and where new projects start, takes the recommended choice on routine Needs-you items. In the Merge when green merge mode a clean PR of any size merges on its own; the Low risk and Manual modes leave more for Andy. Tolerance limits the ticket size auto-build starts. At every level Andy decides goal changes, spending, secrets and cloud settings, owner-merge files (ones only he merges) and items with no recommendation. Where a project deploys, a merge goes to prod; with dev and prod it goes to dev, and he promotes to prod. He can drive work from the web app installed on his phone.

## Goals and non-goals

Goals, in priority order:

1. Minimal keyboard time: autonomy by default, with limits he can tighten per project. Measure, by the end of March 2027: at most 0.4 Needs-you flags per Done ticket (0.75 in the week of 2026-12-28; Insights → Metrics, Weekly outcomes) and at most 50 PRs Andy merges by hand a week (194 in the 14 days to 2026-12-31; counted from GitHub).
2. 10 projects on the platform, only a couple worked hard at once, picked up as inspiration strikes.
3. Quality a perfectionist staff engineer would ship (bar below). Weekly reviews (architecture, design, product, merged PRs, security) check projects, an Improve run turns repeated problems into PRs, and task evals replay past work to test whether a model or procedure change made agents better or worse.
4. Spend within the target below, optimized as the market changes. Agent tasks run on Claude Code and chat on the Claude API. Ports for other agent tools and providers stay, with nothing built on them (ADR-0273).
5. Everything reachable from the phone.

Non-goals:

- Multi-user or multi-tenant use: one Andy per install.
- Hand review of agent code as the norm.
- The others in ARCHITECTURE §1, except email notifications, which are now built.

## Architectural expectations

- **Stack:** TypeScript monorepo, Cloud Run, Firestore, GitHub Actions for agent tasks, Terraform. Principles and technology: ARCHITECTURE §2 and §11.
- **Cloud:** Scale to zero; minimize operational overhead even at marginally higher usage cost; a cap on everything that scales; no surprise bills (ADR-0028). The platform's target is $20 a month in total: $10 for its model calls and a $10 hosting budget. Development agents run on the Claude subscription and are not counted (Andy, 2026-12-29; ADR-0654).
- **Environments:** The control plane has prod only. A managed project that deploys has prod plus PR previews, or dev and prod when it opts in (ADR-0050).
- **Constraints:** Contract-first; GCP specifics behind ports so a local mode only adds adapters (ADR-0032). Agents read-only, writes as PRs, public-repo hygiene, continuous review (ARCHITECTURE §9). The web UI and MCP stay in sync (Andy, 2026-12-31): what Andy does from Claude works in both (ADR-0148). Simple over clever, reuse popular libraries, one responsibility per unit, boring solutions, patterns already in the codebase (`AGENTS.md`). Tickets take Shortcut's simplicity as the starting point, not a clone (ADR-0058, ADR-0070): feature, chore, bug or spike; board order is priority; markdown; simple lanes. Automatic by default, editable everywhere, never complicated or over-engineered.
- **Quality bar:** For anything called shipped, here and in managed projects: tests, CI green, security and adversarial review passed, docs current, and production monitoring (an uptime check and a 5xx alert per prod service; no error budget, Andy, 2026-12-29). Code is simple, clear, efficient and scalable: a change that adds complexity, duplication or an unbounded cost is not done (Andy, 2026-12-10).
- **Design:** The design file is `apps/web/design.md` (ADR-0059); every ticket that changes the UI follows it. A modern, minimalist design of its own, biased toward deciding rather than operating.

## Open questions

- Whether and when to open the devkit to others (ADR-0032 phase 1).
