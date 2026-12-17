#!/usr/bin/env node
// One issuance path:
//   ADMIN_SECRET=... node api/admin.mjs invite <email> <balance_usd>
// Talks to https://api.spyglass.run by default; set SPYGLASS_API only for a
// local dev server. The invite link it prints is always on the canonical
// host, wherever the request was sent.
// The amount is US dollars of free balance; 0 issues a link without granting.
// An email is an account's identity — one email, one account. Inviting a
// new email creates the account; inviting an email that already has one
// grants on that account and replaces its link, headlined EXISTING with
// the resulting balance. Topping up is this same command; there is no
// separate top-up action and no --existing flag.
// Every run is a new issuance with its own ref. To retry the same issuance
// (same link, no second grant) pass its ref back explicitly with --ref.
// The ref is printed before the request is sent: if the response is lost,
// the grant may already have landed, and retrying with --ref is the only
// way to get the same link back without granting twice.
const [command, ...args] = process.argv.slice(2);
const api = process.env.SPYGLASS_API ?? "https://api.spyglass.run";
const flags = [];
const positional = [];
let retryRef = null, valid = command === "invite";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--ref" && args[i + 1]) retryRef = args[++i];
  else if (args[i].startsWith("--")) { flags.push(args[i]); valid = false; }
  else positional.push(args[i]);
}
const [email, balanceUsd] = positional;
if (positional.length !== 2) valid = false;
if (!valid || !/^\d+(\.\d{1,2})?$/.test(balanceUsd ?? "") || !process.env.ADMIN_SECRET ||
    !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email ?? "")) {
  console.error("usage: ADMIN_SECRET=... node api/admin.mjs invite <email> <balance_usd> [--ref <ref>]");
  if (command === "topup")
    console.error("topup is gone: inviting an email that already has an account grants on that account. Use: invite <email> <balance_usd>");
  if (flags.includes("--existing"))
    console.error("--existing is gone: an invite for an email that already has an account grants on that account automatically.");
  process.exit(2);
}
const ref = retryRef ?? `beta-${email.toLowerCase()}-${crypto.randomUUID()}`;
console.log(`Ref: ${ref}`);
console.log(`If the response is lost, retry this same issuance with --ref ${ref} (same link, no second grant) instead of running without --ref.`);
let response, data;
try {
  response = await fetch(`${api}/v1/admin/invites`, {
    method: "POST", headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` },
    body: JSON.stringify({ email, balance_usd: Number(balanceUsd), ref }),
    // A black-holed connection must not hang forever after the ref is
    // printed: 30s, then the catch below tells the operator to retry
    // with --ref (the grant may already have landed).
    signal: AbortSignal.timeout(30_000),
  });
  data = await response.json();
} catch (error) {
  console.error(`No usable response from ${api} (${error.message}). The grant may already have landed; retry with --ref ${ref} to get the same link without granting twice.`);
  process.exit(1);
}
if (!response.ok) { console.error(`${data.error?.message ?? `HTTP ${response.status}`} (ref: ${ref})`); process.exit(1); }
console.log(`${data.replayed ? "Same issuance replayed — nothing granted again" : data.account_created ? "NEW account created" : "EXISTING account — balance and history carry over"} for ${data.email} (${data.user_id}). Balance: $${data.balance_usd.toFixed(2)}. Ref: ${ref}`);
if (data.link_replaced) console.log(data.message ?? "The grant landed, but a newer invite replaced this link while granting, so this link no longer works. Use the newest link; do not grant again to fix the link.");
else if (data.emailed) console.log(`Invite emailed to ${data.email}.`);
else console.log(`Send this to ${data.email}:\n\n${data.message}`);
