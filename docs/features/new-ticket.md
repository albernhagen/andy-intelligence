# New ticket

A three-step wizard to add work below milestone and epic level from any screen (AI-632): describe it, refine it with Claude in place, then start it with the project's defaults.

Open it with the **New ticket** button (top of the desktop sidebar; **New** in the phone bottom bar), `c` outside a field, or "New ticket" in the command palette.

| Step        | What happens                                                                                                                                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe | Project (the picked one; under All projects, the last used), title (required), description and epic (optional). **Save to Ideas** creates it and closes; **Next: refine** creates it in Ideas and goes on.                                                           |
| 2. Refine   | The refine chat ([refine-chat.md](refine-chat.md)) on the new ticket, still in Ideas so auto-refine can't race it (ADR-0233). Apply writes the fields; with nothing left to ask the ticket is Ready. **Skip to start** leaves it as is.                              |
| 3. Start    | Where it goes, each option worded by the project's automation settings (auto-refine, auto-build, builds on, merge mode) and the default picked: Up next or Leave in Ideas; once Ready, Keep Ready or Start build now. **Finish** does it; a link opens the settings. |

Every close toasts `Created KEY: title` with **Open**. A failed write keeps the step, the error and what you typed. Each step is a call MCP also makes: `create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`, `build`.

**How to use:** press `c`, type a title, **Next: refine**, **Refine with Claude**, **Apply to the ticket**, **Next: start**, **Finish**.
