# Pricing

**Know the cost before you run. Never pay for failed jobs. Never spend
more than you authorize.**

spyglass is priced in dollars. Video is **$0.10 per minute** at 1 frame per
second ($6.00 per hour); images are **$2.00 per 1,000**. Object discovery is
included with annotation. The service is in private beta, by invitation:
invites grant **$20.00 of free processing balance by default** (an
individual invite may grant a different amount), and beta accounts can buy
more balance (below).

## How charging works

- You pay only for processed frames. A 10-minute video sampled at 1 FPS is
  600 frames and costs $1.00; sampled at 0.5 FPS it is 300 frames and costs
  $0.50. Density scales the price linearly: 2 FPS is $0.20 per minute.
- Images are $0.002 each: 1,000 images cost $2.00.
- When a job is created, its estimated maximum — the most the requested
  frames/images can produce — is reserved from your balance; it settles for
  what it produced and the difference is released. `--max-cost` is the
  ceiling you authorize, not the amount reserved or charged, and a job never
  costs more than that ceiling.
- A job that fails costs $0. A job is never charged twice: running the same
  `annotate` command again resumes the same job.
- An annotation that finds zero objects in the whole dataset also costs
  $0, and the dataset and report are still delivered. Negative images
  inside a dataset that found something charge normally; the produced
  frames still count toward usage caps, and the estimated maximum is
  still reserved up front and released in full for an empty dataset.
- One job currently takes at most 2,000 frames, so at 1 FPS a single job
  covers about 33 minutes of video. Split longer footage across jobs for now.

## Object discovery

You do not have to name the objects. Discovery samples frames from your
footage and names what is there:

- With `annotate --objects auto`, discovery is included: up to 20 sampled
  frames, within a per-account daily cap of 10 included discoveries per rolling 24 hours. Its $0.25 is
  held up front and refunded when the annotation completes, fails, times out,
  or is cancelled after queueing, so the net cost is then the annotation
  alone; one `--max-cost` authorizes the whole run. The one exception:
  cancelling the annotation while it is still uploading does not refund the
  hold — discovery was already delivered — so that run costs $0.25.
- `spyglass discover` is included by default on the same terms: $0.25 upfront, refunded
  when an annotate from its `discovery_id` settles, media reused with no second upload.
  `--standalone` (or abandoning the discovery) pays the flat $0.25 when it finds objects;
  $0 when it finds nothing.

Four numbers, kept separate everywhere (estimate `budget` fields): the **final cost**, the
**upfront amount** taken from balance, the **balance temporarily required**, and the
**conditional refund**. Example: annotation priced at $0.10 after included discovery —
discovery takes $0.25 upfront, annotation reserves $0.10 before the refund lands, so $0.35
of balance is temporarily required, then $0.25 is refunded when the linked annotate settles
(completes, fails, or is cancelled after starting; not if cancelled while uploading, and
not if discovery is abandoned) and the final cost is $0.10. `--max-cost` caps the upfront
amount one command may take: `discover --max-cost 0.25` authorises that upfront fee, and
`annotate --discovery-id ... --max-cost <cap>` caps the annotate leg with the refund on
top. Before starting the flow, estimate it whole (`estimate <input> --objects auto` prices
both legs even if you then choose classes yourself) and do not start if the temporarily
required total exceeds what the user authorised having taken from balance, even when the
final cost is lower.
- `spyglass estimate --objects auto` prints the maximum before you spend
  anything.

See [Object discovery](/docs/object-discovery).

## Check before you spend

`estimate` uploads nothing and prints the most dollars the job can cost:

```bash
spyglass estimate ./video.mp4 --objects "hand" --frames 200
```

```text
Up to $0.34. Balance: $20.00. You pay only for processed frames.
```

Then run `annotate` with a ceiling at or above that number:

```bash
spyglass annotate ./video.mp4 --objects "hand" --frames 200 --max-cost 0.50
```

## Adding balance

When the free balance runs low, a beta account can buy **$20.00 of balance**
at a time: **R$99 by Pix** or **US$20 by card**, through Stripe Checkout.

```bash
spyglass topup --pix    # Pix, charged in BRL
spyglass topup --card   # card, charged in USD
```

The command prints a checkout link. The person paying opens it and completes
the payment; an agent should hand over the link, never pay for the user.
Opening the link adds nothing — the balance lands when the payment confirms,
and Pix confirms asynchronously, so check with `spyglass balance` before
starting the job that needed it.

## Check your balance

```bash
spyglass balance
```

```text
$20.00 balance (video $0.10/min at 1 FPS, images $2 per 1,000)
```

The output also lists recent ledger entries when you use `--json`.

## Cancel

Cancelling a job costs $0 in any state — uploading, queued or processing —
and its own reservation is released in full. Frames of a job cancelled after
queueing may still count toward service usage caps, but no money is charged
for the job itself. A job that fails or times out also costs $0. The one
exception is the discovery hold above: cancelling an
`annotate --objects auto` run while it is still uploading does not refund
the $0.25 hold, because discovery was already delivered. See
[Batch processing](/docs/batch-processing).
