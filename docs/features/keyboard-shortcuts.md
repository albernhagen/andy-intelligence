# Keyboard shortcuts

Move through and act on the inbox and board without the mouse (AI-338). `j` / `k` step through every inbox item (each row picked as focus reaches it, AI-371; plans, milestone drafts and reviews, epics to break down and config proposals too, AI-544) or board cards with a visible focus outline; `Enter` opens the focused ticket or item or chooses a focused answer; settling the picked item focuses the next (AI-544); `a` focuses the picked ticket's answer field; `1`–`9` focus the answer showing that key (no single key answers anything); on the board, `x` picks the focused Ideas card and `Esc` clears the picks (AI-999); on Board → Ideas, `u`, `s` and `d` move the focused idea to Up next, keep it or drop it, each with Undo, the one place a single key writes ([ideas-view.md](ideas-view.md), AI-1081); `g i`, `g b`, `g r` go to the inbox, board or Plan (the milestones) in the current scope. Shortcuts never fire while you type in a field.

**How it works:** the web app listens for keys on the inbox, board and other screens and moves focus or navigates. It ignores keys while you type in a field.

**How to use:** press `?` on any screen for the list; `Esc` or a click outside it closes it. The list and the rules for adding one: [`apps/web/design.md`](../../apps/web/design.md) "Keyboard".
