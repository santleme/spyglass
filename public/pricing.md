# Pricing

spyglass is in **private beta, by invitation only** — there is no public
sign-up. Invited accounts receive free processing balance (below) and can buy
more (see Top-ups); every price on this page is charged against that balance.

**Know the cost before you run. Never pay for failed jobs. Never spend more
than you authorize.**

## Unit prices

All amounts are in US dollars (USD). The API accounts in microdollars
(`micro_usd`): 1 USD = 1,000,000 microdollars.

| Item | Price | Unit | Microdollars |
|---|---|---|---|
| Video annotation | $0.10 per minute at 1 FPS ($6.00 per hour) | per produced frame, `ceil(frames * 5000 / 3)` | 100,000 per minute at 1 FPS |
| Image annotation | $2.00 per 1,000 images ($0.002 each) | per produced image | 2,000 per image |
| Object discovery with `annotate --objects auto` | Included, via a $0.25 hold that is refunded (one exception below) | up to 20 sampled frames, within a per-account daily cap on included discovery | 250,000 hold; 0 net when refunded |
| `spyglass discover` | Included by default via a $0.25 upfront fee refunded when an annotate from its `discovery_id` settles; `--standalone` or abandoning it pays $0.25 flat when it finds objects; $0 when it finds nothing | per execution, any number of sampled frames up to 20 | 250,000 upfront; 0 net when refunded or empty |
| Failed, cancelled or timed-out job | $0 for the job itself | per job | 0 (discovery-hold exception below) |
| Annotation that finds zero objects in the whole dataset | $0 — the dataset and report are still delivered | per job | 0 |

Video density scales linearly: 2 FPS is $0.20 per minute, 0.5 FPS is $0.05
per minute. You pay only for processed frames/images that are actually
produced. If an annotation finds **zero objects in the whole dataset**, it
settles at $0 and the dataset and report are still delivered; negative
images inside a dataset that found something charge normally, and the
produced frames still count toward usage caps. The estimated maximum is
still reserved up front and released in full when the dataset is empty.

Cancelling a job costs $0 in any state — uploading, queued or processing —
and its own reservation is released in full. Frames of a job cancelled after
queueing may still count toward service usage caps, but no money is charged
for the job itself.

**One exception:** with `annotate --objects auto`, cancelling the annotation
while it is still **uploading** does **not** refund the $0.25 discovery hold,
so that run costs $0.25. Discovery was already delivered by then, and
refunding it would make standalone discovery free on request. The hold is
refunded when the annotation completes, fails, times out, or is cancelled
after queueing (queued or processing).

## Four numbers that are not the same thing

1. **Unit price** — the table above: $0.10 per minute of video at 1 FPS,
   $2.00 per 1,000 images, $0.25 for a standalone discovery that finds
   objects.
2. **Promotional balance** — an invite grants free processing balance,
   **$20.00 by default** (20,000,000 microdollars); an individual invite may
   grant a different amount, so your balance is whatever your invite
   granted. This is not a price
   and not unlimited use: it is a finite balance that job costs are charged
   against. More balance can be bought with a top-up (below).
3. **Maximum authorized cost** — the ceiling you set with
   `--max-cost <dollars>` (API: `max_cost_micro`). It is a cap, not a charge
   and not the amount reserved: what is reserved from your balance, when the
   job is created, is the job's **estimated maximum** (the most the requested
   frames/images can produce at the unit prices), and a job **never costs
   more than the maximum you authorized**. If the estimated maximum exceeds
   your ceiling, nothing runs and nothing is charged. For
   `annotate --objects auto`, the ceiling must also cover the $0.25
   discovery hold, so the amount to authorize is annotation plus hold; the
   hold is refunded as described above, making the net maximum the
   annotation alone — except cancelling while still uploading, which keeps
   the $0.25 hold.
4. **Final cost vs upfront vs temporarily required balance vs conditional
   refund** — in the discover-then-annotate flow these differ: annotation
   priced at $0.10 after included discovery takes $0.25 upfront for
   discovery plus $0.10 reserved for annotation, so $0.35 of balance is
   temporarily required; the $0.25 is refunded when the linked annotate
   settles (not if cancelled while uploading or discovery is abandoned),
   making the final cost $0.10. Estimate responses carry all four as
   `budget` fields. `--max-cost` caps the upfront amount one command may
   take, so authorisation must cover the temporarily required total, not
   only the final cost.
5. **Actual (settled) cost** — what you finally pay: only the frames/images
   actually produced, at the unit prices above, unless the annotation finds
   zero objects in the whole dataset, which settles at $0 with the dataset
   and report still delivered. The unused part of the reservation is
   released. A job that fails, is cancelled or times out
   settles at $0 for itself, subject to the discovery-hold exception above.

## Top-ups

Beta accounts can buy **$20.00 of balance** (20,000,000 microdollars) at a
time, through Stripe Checkout:

| Package | Pix (BRL) | Card (USD) |
|---|---|---|
| $20.00 of balance | R$99.00 | $20.00 |

`spyglass topup --pix` or `spyglass topup --card` prints the checkout link.
The person paying opens it and completes the payment — an agent never pays on
the user's behalf. Opening the link adds nothing: the balance lands only when
the payment confirms, which for Pix is asynchronous. Check with
`spyglass balance`. At most 10 checkout sessions per account per rolling hour.

## The server is the price authority

This page is a readable copy; the API is the authority. Authenticated
responses return the current prices directly:

- `POST /v1/estimates` returns `max_cost_micro`, your balance, and the full
  `pricing` object — without reserving or charging anything.
- `GET /v1/balance` returns `balance_micro`, `balance_usd`, the `pricing`
  object, and recent ledger entries.

The CLI mirrors this: `spyglass estimate` prints the most a job can cost
before you spend anything, and `spyglass balance` prints your balance and the
unit prices. If this page and an API response ever disagree, trust the API
response.

## Access

Private beta, invite only, no public sign-up. How access and authentication
work: [/auth.md](/auth.md). Human-readable pricing guide with examples:
[/docs/pricing](/docs/pricing). How discovery works:
[/docs/object-discovery](/docs/object-discovery).
