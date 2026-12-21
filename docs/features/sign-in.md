# Sign-in

Google sign-in, allow-listed emails only.

**How it works:** the web app signs in with Google through Firebase and sends the ID token on each API call. The API verifies the token and refuses any email that is unverified or not in its `ALLOWED_EMAILS` list (401 for no or bad token, 403 for not allowed).

**How to use:** open `https://ai.andybernhagen.com` ([custom domain runbook](../runbooks/custom-domain.md)) and sign in with an allowed Google account.
