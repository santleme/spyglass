# Configuration

The CLI reads its settings from environment variables and one config file.

## Environment variables

| Variable | Meaning |
|---|---|
| `SPYGLASS_API` | The API address. Must use `https`, except for `localhost` and `127.0.0.1`. |
| `SPYGLASS_TOKEN` | The token to use. Takes precedence over the saved token. |
| `SPYGLASS_WAIT_MINUTES` | How long one command waits locally for a job leg before exiting `5` (still running). Default `90`. It never changes server-side limits; re-running the same command resumes the job. Set it below your own harness timeout if you drive the CLI from an agent. |
| `SPYGLASS_PROGRESS` | Progress display mode on stderr: `auto` (default), `full`, `compact`, `plain`, `json` or `none`. Same as `--progress`. |
| `XDG_CONFIG_HOME` | Changes the folder of the config file. Default: `~/.config`. |

## The config file

`spyglass join` and `spyglass login` save the API address and the token here:

```text
~/.config/spyglass/config.json
```

The file is created with permissions `0600`, so only your user can read it. `spyglass logout` deletes it.

## Order of precedence

For the API address:

1. `--api <url>`
2. `SPYGLASS_API`
3. The address saved in the config file

For the token:

1. `SPYGLASS_TOKEN`
2. The saved token, sent only to the API that issued it

If you change `SPYGLASS_API` to another server, the saved token is not sent there.

## Options that change the output

| Option | Effect |
|---|---|
| `--json` / `--no-json` | Force JSON or human text. From CLI 0.2.1, JSON is automatic when stdout is not a terminal. |
| `--output <dir>` | Where the dataset is written. Must be empty or missing. |

See [CLI reference](/docs/cli-reference) for every option.
