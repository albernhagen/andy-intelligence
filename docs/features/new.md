# New ticket: describe it, Claude drafts it

One dialog to add a ticket from any screen (AI-632, AI-916). Describe what you want once; Claude drafts the ticket, then the dialog takes it through refine and start, in place. New makes tickets only (AI-1005): epics and milestones come from Plan this change on the Product page (AI-959, AI-961); `create_ticket` with type `epic` stays on MCP.

Open it with the **New** button (top of the desktop sidebar; the + in the phone header), the command palette, or `c` outside a field.

| Step        | What happens                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe | Project and one box, **What do you want done?** **Continue** drafts a title and description with one capped chat turn on the project's chat route (`sort_new_work`). Nothing is created yet.                                                                                                                                                                                            |
| 2. Confirm  | The drafted fields, prefilled: title (required), description and epic (optional). Chat off, failed, or the call fails on the network or server: it starts from your whole text and says why, so New never waits on Claude. A refusal (no access, no project) stays on step 1 with the error. **Save to Ideas** creates it and closes; **Next: refine** creates it in Ideas and goes on. |
| 3. Refine   | The refine chat ([refine-chat.md](refine-chat.md)) on the new ticket, still in Ideas so auto-refine can't race it (ADR-0233). Apply writes the fields; with nothing left to ask the ticket is Ready. **Skip to start** leaves it as is.                                                                                                                                                 |
| 4. Start    | Where it goes, each option worded by the project's automation settings (auto-refine, auto-build, builds on, merge mode) and the default picked: Up next or Leave in Ideas; once Ready, Keep Ready or Start build now. **Finish** does it; a link opens the settings.                                                                                                                    |

Every close toasts `Created KEY: title` with **Open**. A failed write keeps the step, the error and what you typed. Each step is a call MCP also makes: `sort_new_work`, `create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`, `build`.

**How it works:** the web app's dialog calls the same API steps MCP uses, one per step: `sort_new_work` drafts with one capped chat turn, then `create_ticket`, the refine chat and the start. Nothing is created until step 2.

**How to use:** press `c`, describe it, **Continue**, **Next: refine**, **Refine with Claude**, **Apply to the ticket**, **Next: start**, **Finish**.
