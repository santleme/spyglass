# Troubleshooting

Find the message you see. Follow the fix.

## Not signed in

```text
error: Not logged in. Run `spyglass join <invite link>`.
```

Exit code `3`. Sign in with your invite link, or run `spyglass login`. In CI, set `SPYGLASS_TOKEN`. See [Authentication](/docs/authentication).

## No API address

```text
error: No API address. Pass --api <url> or set SPYGLASS_API.
```

Exit code `2`. Run `spyglass join` with your invite link, or set `SPYGLASS_API`. See [Configuration](/docs/configuration).

## The API must use https

```text
error: The API must use https.
```

Exit code `2`. Use an `https` address. `localhost` and `127.0.0.1` are the only exceptions.

## Output directory is not empty

```text
error: Output directory is not empty: ./dataset
```

Exit code `2`. Choose a new `--output` folder, or remove the old one.

## Over budget

```text
error: This job can cost $0.50, above the authorized maximum.
```

Exit code `4`. Run `estimate` to see the most dollars the job can cost. Then raise `--max-cost`, or lower `--frames`.

## Balance too low

```text
error: Needs $0.50; balance is $0.20.
```

Exit code `4`. Check the balance with `spyglass balance`.

## Too many active jobs

```text
error: Too many active jobs, or the service budget is used up for now.
```

Exit code `1`. Wait until one of your jobs completes, or cancel one with `spyglass cancel`.

## Still running

```text
Still running remotely; local wait timed out after 90 minute(s), the job was not cancelled and nothing was charged twice. Resume: <exact command> Check it any time: spyglass status <job>
```

Exit code `5`. The job is not finished and was not cancelled; only the local wait gave up. Re-run the exact command named after `Resume:` — for the discovery leg of `--objects auto` that is the same annotate command, never `spyglass download` on the discovery job, which has no dataset. `SPYGLASS_WAIT_MINUTES` changes the local wait (default 90).

## Results were deleted

```text
error: Results are deleted 24 hours after completion.
```

The job is done, and its results are gone. Running the same `annotate` command again starts a new job, and that job is charged again.

## Some inputs failed

Exit code `1`, and this message:

```text
N inputs failed; see report.json
```

Open `report.json`. The `failures` list says which input failed and why.

## The link is not a media file

```text
error: The link must point straight at an image or video file (.mp4, .mov, .jpg ...), not a web page.
```

Exit code `2`. Use the direct link to the file. Web pages such as YouTube are not supported.

## Rate limited

```text
rate limited, waiting
```

The CLI waits as long as the API's `Retry-After` header asks (1–60 seconds; 30 when the header is missing or unusable) and retries read requests up to 3 times. If it still fails, wait a minute and run the command again.

## Get more help

Include the command you ran, the exit code and the error message. Do not include your token or your invite link.
