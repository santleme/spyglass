# Installation

Install the `spyglass` command on Linux, macOS or Windows with Node.js 20 or newer.

## Requirements

- Node.js 20 or newer. Check with `node --version`.
- npm, which comes with Node.js.
- An invite link. See [Authentication](/docs/authentication).

## Install the CLI

```bash
npm install -g @spyglass-ai/cli
```

Check the install:

```bash
spyglass --version
```

```text
0.2.x
```

## Update

Run the same install command again. npm replaces the installed version.

## Coming from the old tarball install

Run this first, or npm refuses to replace the `spyglass` command (`EEXIST`). Your sign in is kept.

```bash
npm uninstall -g @spyglass/cli
```

## Uninstall

```bash
npm uninstall -g @spyglass-ai/cli
```

Uninstalling the package does not delete your saved sign in. Run `spyglass logout` first to revoke the token. See [Configuration](/docs/configuration) for where the sign in is stored.

## Point the CLI at the API

The CLI needs an API address. `spyglass join` sets it from the invite link. You can also set it yourself:

```bash
export SPYGLASS_API="https://spyglass-api.reforma-ai-lucas-coimbra.workers.dev"
```

The API address must use `https`. The only exception is `localhost` and `127.0.0.1`, for local testing.
