/** Human help text: grouping, order, examples and flag wording. Presentation only; names, flags and
 *  behaviour live in index.ts. Limits quoted here mirror LIMITS in api/src/index.ts. */
import type { Command, Help } from "commander";

export const JOIN = 'spyglass join "<invite link>"';

export const DESCRIPTION = "Turn a video or folder of photos into a training-ready dataset by naming what to find. You set the dollar cap before anything runs; you are never charged above it.";

const examples = (lines: string[]) => `\nExamples:\n${lines.map((line) => `  ${line}`).join("\n")}`;

/** Command groups in the order they are listed. */
const GROUPS: [string, string[]][] = [
  ["Start here:", ["join", "estimate", "discover", "annotate"]],
  ["Check your work:", ["jobs", "status", "evidence", "download", "cancel"]],
  ["Account:", ["balance", "topup", "limits", "whoami", "login", "logout", "doctor"]],
];

/** `summary` is the line in the command list, `description` opens the command's own help. */
const TEXT: Record<string, { summary: string; description?: string; after?: string }> = {
  join: {
    summary: "accept an invite link",
    description: "Accept your invite and sign this device in. Joining costs nothing.",
    after: examples([
      'spyglass join "https://<api>/join#inv_<code>"',
      'spyglass --json join "https://<api>/join#inv_<code>"',
    ]),
  },
  estimate: {
    summary: "see the most a job could cost",
    description: "See the most a job could cost, before spending anything. Nothing is charged and nothing is uploaded. The budget fields separate final cost, upfront amount, temporarily required balance and any conditional discovery refund; with --objects auto they cover both legs before you start. With --discovery-id it prices annotating a completed discovery's media, with no input.",
    after: examples([
      "spyglass estimate ./video.mp4 --objects auto --frames 200",
      'spyglass estimate --discovery-id job_x --objects "forklift,person" --format yolo',
    ]),
  },
  discover: {
    summary: "list the objects in your media",
    description: "List the objects in your images or video, without labeling them. Discovery is a flat $0.25 upfront for up to 20 sampled frames, never above your cap, and included by default: annotating from the returned discovery_id within 24 hours refunds the fee when the annotate settles and reuses the uploaded media, so the final cost is the annotation alone — but balance must temporarily cover both legs before the refund. An abandoned discovery pays the $0.25. --standalone pays the fee with no refund. Estimate with --objects auto first to see the full-flow numbers.",
    after: examples([
      "spyglass discover ./video.mp4 --max-cost 0.25",
      'spyglass annotate --discovery-id job_x --objects "bus,car" --max-cost 0.50 --output ./dataset',
    ]),
  },
  annotate: {
    summary: "build the dataset and download it",
    description: "Build the dataset and download it. You set the dollar cap; you are never charged above it. Video is $0.10 per minute at 1 frame per second, images $2 per 1,000, and you pay only for processed frames; an annotation that finds zero objects in the whole dataset settles at $0. Up to 2,000 frames per job and 4 active jobs. With --discovery-id, the discovery's media is reused: no input, no upload.",
    after: examples([
      "spyglass annotate ./video.mp4 --objects auto --frames 200 --max-cost 1.00 --output ./dataset",
      'spyglass annotate --discovery-id job_x --objects "bus,car" --max-cost 0.50 --output ./dataset',
    ]),
  },
  jobs: { summary: "your recent jobs" },
  status: { summary: "see where one job is" },
  evidence: {
    summary: "the full evidence behind a discovery",
    description: "Print the detailed evidence recorded for a discovery job: every phrase and span behind its candidates, including what was dropped and why. Costs nothing, works only on your own jobs, and expires with the job's 24-hour retention. The compact summary already rides in discover and status output; ask for this only when you need the whole record, and pipe --json through jq rather than reading it whole.",
  },
  download: { summary: "download a job's dataset, waiting if it is still running" },
  cancel: { summary: "stop a job: always free, you are never charged for cancelling" },
  balance: { summary: "your dollar balance" },
  topup: {
    summary: "add balance by Pix or card",
    description: "Add prepaid balance: prints a hosted Stripe Checkout link for one balance package, Pix charged in BRL or card in USD — choose exactly one. Opening the link credits nothing; the balance lands when the payment confirms (Pix confirms asynchronously), then spyglass balance shows it. Only works when payments are enabled on the deployment; until then it answers billing_not_configured and charges nothing.",
    after: examples([
      "spyglass topup --pix",
      "spyglass topup --card",
    ]),
  },
  limits: { summary: "your balance and active jobs" },
  whoami: { summary: "show the account you are signed in to" },
  login: { summary: "sign in again in the browser", after: `\nNew here? Start with: ${JOIN}` },
  logout: { summary: "revoke this device's token" },
  doctor: { summary: "check version, API reachability and login" },
};

const ROOT_EXAMPLES = [
  JOIN,
  "spyglass estimate ./video.mp4 --objects auto --frames 200",
  "spyglass annotate ./video.mp4 --objects auto --frames 200 --max-cost 1.00 --output ./dataset",
  'spyglass annotate ./photos --objects "forklift,person" --max-cost 0.50 --output ./dataset',
];

const OPTION_ORDER = ["--json", "--no-json", "--api", "--progress", "--version", "--help"];

function rootHelp(program: Command, helper: Help): string {
  const width = helper.padWidth(program, helper);
  const item = (term: string, text: string) => helper.formatItem(term, width, text, helper);
  const groups = GROUPS.flatMap(([title, names]) => [
    title,
    ...names.map((name) => {
      const command = program.commands.find((c) => c.name() === name)!;
      return item(helper.subcommandTerm(command), helper.subcommandDescription(command));
    }),
    "",
  ]);
  const options = helper.visibleOptions(program)
    .sort((a, b) => OPTION_ORDER.indexOf(a.long!) - OPTION_ORDER.indexOf(b.long!))
    .map((o) => item(helper.optionTerm(o), helper.optionDescription(o)));
  // Examples are written out unwrapped so each one can be copied as a single line.
  return [helper.boxWrap(program.description(), helper.helpWidth ?? 80), examples(ROOT_EXAMPLES), "",
    ...groups, "Options:", ...options, ""].join("\n");
}

/** Call once every command exists: subcommands copy the parent's help settings when created. */
export function describe(program: Command): void {
  for (const command of program.commands) {
    const text = TEXT[command.name()];
    if (!text) continue;
    command.summary(text.summary).description(text.description ?? text.summary);
    if (text.after) command.addHelpText("after", text.after);
  }
  program.configureHelp({ formatHelp: (command, helper) => rootHelp(command, helper) });
}
