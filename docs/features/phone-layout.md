# Phone layout

Below 640 px the app uses its phone layout: navigation in a bottom bar with the sidebar's five links (Inbox, Product, Architecture, Board, Insights; AI-775), and in the header New ticket (+) and the menu (every settings page, theme, Sign out), 44 px touch targets, iPhone safe areas respected (AI-173: M7.3: Phone shell). No screen scrolls sideways (AI-325: Phone: no screen scrolls sideways). Settings controls and the board's switches are 44 px targets, and the board's switches sit under its title (AI-334: Phone: 44 px targets on settings and the board's title row). The board shows one stage at a time: stage tabs with counts above one full-width lane, opening on the first stage with a ticket that needs you, else In progress; the work views are one View menu, the other controls sit under Options, and a ticket's panel moves it between stages (AI-337: Phone board: one stage at a time).

**How it works:** the web app switches layout in the browser by screen width (640 px breakpoint); no server setting or separate phone app is involved. The same pages and data render with phone navigation and controls.

**How to use:** open the app on a phone, or narrow the browser window below 640 px; nothing to turn on.
