# Authentication

spyglass accounts are created by invitation. Sign in with an invite link, or with a browser login.

Agents starting from an invite link should read [auth.md](https://spyglass.run/auth.md) first: it summarizes the whole sign-in process — installing the CLI, `join`, token handling, and the first job — in one file.

## Sign in with an invite link

```bash
spyglass join "<your invite link>"
```

```text
Logged in as you@example.com. Try: spyglass balance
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

`whoami` prints the account email, or its `user_id` on legacy accounts without one. Each email identifies one account: issuing a new invite for the same email adds the grant to that account and replaces its link. `logout` revokes only the token it presents on the server and deletes the local config file; it does not revoke other tokens on the account.

## Use a token in CI

Set two environment variables. No browser is needed.

```bash
export SPYGLASS_API="https://api.spyglass.run"
export SPYGLASS_TOKEN="<token>"
spyglass balance
```

`SPYGLASS_TOKEN` takes precedence over the saved token. Keep it out of source control. A token is an account credential.

## Authenticate HTTP requests

Send the token in the `Authorization` header:

```text
Authorization: Bearer <token>
```

See [API reference](/docs/api-reference).
