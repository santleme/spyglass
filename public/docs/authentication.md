# Authentication

Spyglass accounts are created by invitation. Sign in with an invite link, or with a browser login.

## Sign in with an invite link

```bash
spyglass join "<your invite link>"
```

```text
Logged in as you@example.com. Try: spyglass credits
```

An invite link has the form `https://<host>/join#inv_...`. The part after `#` is the invite. `join` reads the host as the API address and saves the token.

## Sign in with a browser

The CLI must already know the API address. Set `SPYGLASS_API` or pass `--api`. See [Configuration](/docs/configuration).

```bash
spyglass login
```

```text
Open https://<host>/activate?code=BCDF2345
Code: BCDF2345
```

Open the URL and check that the code matches your terminal. Enter your invite code, the `inv_...` part of your invite link. The CLI then finishes the sign in. The code expires after 10 minutes.

## Check and revoke

```bash
spyglass whoami
spyglass logout
```

`whoami` prints the account email. `logout` revokes the token on the server and deletes the local config file.

## Use a token in CI

Set two environment variables. No browser is needed.

```bash
export SPYGLASS_API="https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev"
export SPYGLASS_TOKEN="<token>"
spyglass credits
```

`SPYGLASS_TOKEN` takes precedence over the saved token. Keep it out of source control. A token is an account credential.

## Authenticate HTTP requests

Send the token in the `Authorization` header:

```text
Authorization: Bearer <token>
```

See [API reference](/docs/api-reference).
