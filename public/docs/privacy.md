# Privacy

What spyglass receives, where it is processed, and how long it is kept. This page states how the service handles data today.

## What you send

- Media files: the images and videos a job labels. A direct link to a media file is downloaded by your machine first, then uploaded; spyglass servers do not fetch the link.
- Job settings: the object names to find, the export format, the frame sampling and the file names and sizes of the inputs.
- Account details: the email address tied to your invite, and the authentication token your CLI sends with each request.
- Access requests: the [home page](/) publishes a contact email for beta access. The request link asks for your name, your organization and what you want to annotate; sending it shares those answers and your email address with spyglass.

## Where it is processed

Processing runs with these providers:

- Cloudflare hosts the API (Workers), the database (D1) and private file storage (R2) for uploads and results. During object discovery, sampled frames from your media are also checked by Clef-2 on Cloudflare Workers AI to verify ambiguous concepts.
- Modal runs the GPU engine: SAM 3 labeling and concept discovery.
- Vercel hosts this website.
- Resend sends the invite email when email delivery is configured.

Annotations are model output and are not human reviewed.

Your files are not used to train models.

Do not upload patient information, or other data you are not allowed to share. spyglass does not claim a compliance certification.

## How long it is kept

- Annotate inputs are deleted after processing finishes, fails with a report from the engine, or is cancelled. Discovery inputs are the exception: they are kept so an annotate job can reuse them without a second upload, for up to 24 hours after the discovery was created; an annotate started in that window keeps them until it finishes plus the retention window below. If a job times out or stops reporting, its inputs are removed by the retention sweep instead, about 24 hours after the job last updated.
- Finished job metadata and result files — including the sampled frames from a discovery job — are removed after about 24 hours. Download the dataset within that time.
- After that, a minimal idempotency record remains so a retry cannot be charged twice. It keeps the job and account ids, the idempotency key, the final state, the reserved and used amounts, the error message if the job failed, and timestamps; the job settings, file list and report are cleared. The record itself is deleted after about another 24 hours, unless a later retry attempt still depends on it.
- The billing ledger is retained for billing history.
- Short-lived per-minute rate-limit counters are keyed by account id or IP address and pruned by the scheduled cleanup.

## Tokens and local config

The server stores a SHA-256 hash of your token, not the token itself. See [Authentication](/docs/authentication).

On your machine, `spyglass join` and `spyglass login` save the API address and the token in `~/.config/spyglass/config.json`, created with permissions `0600` so only your user can read it. `spyglass logout` revokes the token on the server and deletes the local config file. See [Configuration](/docs/configuration).

## This website

This website is hosted on Vercel and uses Vercel Analytics. The only cookie spyglass sets is an admin sign-in cookie on the API domain (`spyglass_admin`, HttpOnly, 12 hours); it is not set for site visitors or CLI users.

## Access and contact

spyglass is in private beta, and access is by invitation. Access requests start from the contact email linked on the [home page](/), as described above.

See [Concepts](/docs/concepts) for the short version of how your data is handled, and the [FAQ](/docs/faq) for retention answers.
