# Epics on the board

An epic gets no board card, since nobody builds it; lanes, lane counts and work-view chips leave epics out (AI-403). Its tickets sit under its header (Group by epic, and Ideas): key and title link to the epic's panel, with "N of M done" (Done of non-Cancelled tickets). Under Group by epic the header is a tinted block: key, full bold title (two lines at most), a progress bar and the open sizes ("2 M · 1 L left") (AI-641). Titles follow [epic titles](epic-titles.md). A child epic's header names its parent. The roadmap lists every epic under its milestone, child epics indented, then a No milestone group.

**How it works:** the web board and MCP `board` read the same tickets and drop those of type epic from lanes and per-stage counts (MCP `status` too). Each header's progress is counted from its child tickets on each read, and an epic's state follows its tickets ([epic state](epic-state.md)).

**How to use:** turn on Group by epic, or open Ideas, and click an epic's title. An epic with no tickets: pick it in the board's Epic filter and click Open, or find it on the Roadmap or with Cmd+K. Create one with New epic on a [milestone page](milestone-page.md), or add a ticket and set its Type to Epic in its panel.
