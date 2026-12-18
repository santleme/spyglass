# Object discovery

You do not have to name the objects. Point spyglass at a video or images and it discovers what is there, then labels it.

## Discover concepts

```bash
spyglass discover ./video.mp4 --max-cost 0.25
```

Discovery samples up to 20 frames (about one per minute of video), names the objects in each, and returns the concepts ranked by how many sampled frames they appear in, with their category and example phrases. Ambiguous concepts are verified visually against the stored sampled frame (kept at full resolution; the captioner itself sees a copy capped at 1024 px on the long side); ones that are not actually present are dropped, and each concept is marked `verified` true or null.

Discovery is a flat $0.25 per execution when it finds objects, sampling up to 20 frames, $0 when it finds nothing, and included by default:
annotate from the returned `discovery_id` within 24 hours and the fee is refunded, with the
uploaded media reused (no second upload). `--standalone` pays the fee with no refund; an
abandoned discovery still pays it.

## Choose the classes yourself (agent-guided)

```bash
spyglass discover ./video.mp4 --max-cost 0.25 --json
spyglass annotate --discovery-id job_x --objects "bus,car" --max-cost 0.50 --output ./dataset
```

The discover output carries structured `candidates` (aliases, categories, frames seen,
example phrases, verified state and advisory warnings), `suggested` (the current top-10
ranking `--objects auto` uses), `experimental_suggestion` (a warnings-first heuristic
inspired by an offline sanity ranking, not an exact reproduction of it; it does not
replace `suggested`), `max_classes`, `reusable` with `reusable_unavailable_reason` and
`linked_annotate_job_id`, and `expires_at`. Pick up to 10 classes with your project's context — you may add concepts
discovery did not find — then annotate from the `discovery_id` with no input. One discovery
backs one live or completed annotate job.

## Evidence: what did not survive, and why

Discovery is opinionated about infrastructure and flexible about semantics: the
normalisation that turns caption phrases into candidates (attributes stripped, parts
dropped, synonyms consolidated) is a fallback for `--objects auto`, not a taxonomy you
must accept. So the discover output also carries compact structured `evidence` beside
the candidates:

- `concepts.<name>.span_forms` — the original forms that were transformed into each
  concept ("red traffic light" → "traffic light", "ceramic capacitor" → "capacitor"),
  with counts and the frames they were seen in. Only transformed forms ride along;
  aliases and example phrases are already in `candidates`.
- `dropped_spans` — spans that became no concept, aggregated with the structured
  `reason` that dropped them ("robot arm" as `part_head`). A part in one project is
  the class itself in another; the evidence lets the calling agent decide.
- `parsed_phrases_without_spans` — parsed caption phrases nothing was extracted from, as capped
  examples with the total counted. Caps are declared in `truncation` (`caps` and
  `omitted`), never silent — including global caps on how many concepts and
  verifier rejections the compact tier carries, so its size is a contract,
  not a function of the corpus. The full block is always in the detail tier.
- `verifier_rejections` — concepts removed by visual verification, with the reason,
  threshold and best probability, instead of vanishing silently.
- `counts` and `relations_total` — how much evidence there is in all.

Evidence is not a decision: nothing in it merges, promotes or removes a candidate, and
`suggested` and `--objects auto` are computed exactly as before, ignoring it. The full
record — raw caption answers, every parsed phrase and span per frame, with suggested relations — is
available on demand, free, for the job's owner only:

```bash
spyglass evidence job_x --json | jq '.evidence.frames[0]'
```

Evidence is accessible for 24 hours after the discovery ends. After that, the detail
endpoint returns `410` and the compact view omits it even if a linked annotate still
needs the discovery's inputs. A periodic sweep removes the stored evidence independently
of those inputs. An allowed explicit job delete removes it immediately, and it is never part of a
delivered dataset (`concepts.json` carries no evidence). Discoveries recorded before
evidence existed simply carry no `evidence` field. The job list omits the compact
field; fetch the single job (`spyglass status <job> --json`) to read it. Successful
job and discovery JSON responses use `Cache-Control: no-store`, including the compact view.

## Label without naming

```bash
spyglass annotate ./video.mp4 --objects auto --frames 500 --max-cost 1.00
```

`--objects auto` runs discovery first, takes the top concepts, and labels the dataset with them. The media is uploaded once, for discovery; the annotation leg reuses the retained inputs server-side, so nothing is uploaded twice. Discovery is included with annotation (up to 20 sampled frames, within a per-account daily limit): the $0.25 is held up front and refunded when the annotation completes, fails, times out, or is cancelled after queueing — but not when it is cancelled while still uploading, because discovery was already delivered, so that run costs $0.25. One `--max-cost` covers hold plus labeling; if it cannot, nothing runs and nothing is charged.

## Estimate first

```bash
spyglass estimate ./video.mp4 --objects auto --frames 500
```

The estimate shows the discovery maximum, the labeling maximum, and the total. It uploads nothing.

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

`expires_at` is when authorisation to start a new annotate from a discovery ends (24 hours
after creation). The discovery's inputs themselves live longer when needed: an annotate
started in time keeps them until it finishes plus the retention window, so a job queued
near expiry is never stranded by the purge.
