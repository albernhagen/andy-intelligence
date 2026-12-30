# Most-shared files in planning

Refine and epic breakdown see which code files hold back the most builds (AI-1401). Tickets that edit the same file can't build side by side (see [File leases](file-leases.md)), so both steps get the project's up to 10 code files named most often by its last 50 finished build tasks, each with how many builds named it. They give sibling tickets different files where the ticket allows. When a ticket needs a file more than 5 recent builds named, they say so in the summary and propose a ticket that splits that file.

The list leaves out shared doc folders, the hub files, globs, folders, and files only one build named. A project with fewer than 5 finished build tasks gets no list, and if the build tasks or file leases can't be read the task starts without one (logged as `shared files unreadable`, component `runs`).

**How it works:** when a refine or plan-epic task starts, the run service reads the project's build tasks that ended in the last 90 days (at most 500 runs) and its live file leases. It counts each file once per build, adding a ticket's lease to its newest build. The prompt gets the list as an untrusted `<shared-files>` block after the ticket or epic data. Nothing new is stored.

**How to use:** nothing to set. Open a refine or plan-epic task's prompt to see the list it got.
