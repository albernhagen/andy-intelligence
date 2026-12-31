# 2026-12-31: Interrupt Andy only when work really stops (AI-1460)

- Andy (Dec 31): "make sure notifications really need me for all managed projects and find ways to optimize further if we can."
- Measured: six "1 item is blocking all work" alerts went out on Dec 30. The ones traced were each about one ticket or one PR while the project kept merging.
- "Blocking all work" now needs a platform fix that three or more of a project's tickets wait on, or a project where nothing started or merged for 24 hours.
- An update from main at its daily cap is flagged only when it also hit the cap the day before. A cancelled platform fix starts the waiting build again once before Andy is asked.
- Andy chose "Both" on Dec 31 for the two rules that touch security: refine rates only access, credentials, security, private data and steering text as `trust`, so product wording and made-up sample data questions are answered; and a security alert leaves Needs-you while its own bump ticket is moving, for at most 48 hours.
