# 2026-12-31: A new project's first Terraform apply waits for its APIs (AI-1482)

- Andy's guided deploy trial stopped at step 11 of 14 with `accessNotConfigured`: `project-env` turned on the IAM API and created service accounts in the same apply, and no account depended on the API.
- Service accounts now wait for the APIs, and the deploy turns every API on before Terraform runs, minutes before its first use. A test fails when its list and the Terraform modules' differ.
- A failed Terraform command now shows each error's message and resource; the last five lines alone hid the message.
- A hand step the deploy can't check says that pressing Enter marks it done.
