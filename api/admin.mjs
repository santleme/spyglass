#!/usr/bin/env node
// Two separate actions, never blurred:
//   ADMIN_SECRET=... node api/admin.mjs invite [email] <balance_usd>
//   ADMIN_SECRET=... node api/admin.mjs topup <user_id> <balance_usd>
// Talks to https://api.spyglass.run by default; set SPYGLASS_API only for a
// local dev server. The invite link it prints is always on the canonical
// host, wherever the request was sent.
// The amount is US dollars of free balance; 0 issues a link without granting.
// `invite` ALWAYS creates a new isolated account with exactly that balance
// and an empty history. The email is an optional label, never an identity:
// inviting an email that already has an account creates another fresh one
// beside it, and omitting the email works too. There is no --existing flag
// on an invite; granting on an account that already exists is the separate
// `topup` action, addressed by user_id (printed by every invite and shown
// in the /admin list), which also replaces that account's link.
// Every run is a new issuance with its own ref. To retry the same issuance
// (same link, no second grant, no second account) pass its ref back
// explicitly with --ref. The ref is printed before the request is sent: if
// the response is lost, the grant may already have landed, and retrying
// with --ref is the only way to get the same link back without granting
// twice.
const [command, ...args] = process.argv.slice(2);
const api = process.env.SPYGLASS_API ?? "https://api.spyglass.run";
const flags = [];
const positional = [];
let retryRef = null, valid = true;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--ref" && args[i + 1]) retryRef = args[++i];
  else if (args[i].startsWith("--")) { flags.push(args[i]); valid = false; }
  else positional.push(args[i]);
}
// invite takes [email] <balance_usd>: a lone number means no email label.
let email = null, userId = null, balanceUsd = null;
if (command === "invite") {
  if (positional.length === 1) [balanceUsd] = positional;
  else if (positional.length === 2) [email, balanceUsd] = positional;
  else valid = false;
} else if (command === "topup") {
  if (positional.length === 2) [userId, balanceUsd] = positional;
  else valid = false;
} else valid = false;
if (!valid || !/^\d+(\.\d{1,2})?$/.test(balanceUsd ?? "") || !process.env.ADMIN_SECRET ||
    (email !== null && !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email)) ||
    (userId !== null && !/^usr_\w+$/.test(userId))) {
  console.error("usage: ADMIN_SECRET=... node api/admin.mjs invite [email] <balance_usd> [--ref <ref>]");
  console.error("       ADMIN_SECRET=... node api/admin.mjs topup <user_id> <balance_usd> [--ref <ref>]");
  if (flags.includes("--existing"))
    console.error("--existing is gone: an invite always creates a new isolated account. To grant on an existing account, use: topup <user_id> <balance_usd>");
  process.exit(2);
}
const ref = retryRef ?? (command === "invite"
  ? `beta-${email ? `${email.toLowerCase()}-` : ""}${crypto.randomUUID()}`
  : `topup-${userId}-${crypto.randomUUID()}`);
console.log(`Ref: ${ref}`);
console.log(`If the response is lost, retry this same issuance with --ref ${ref} (same link, no second grant) instead of running without --ref.`);
let response, data;
try {
  response = await fetch(`${api}/v1/admin/${command === "invite" ? "invites" : "top-ups"}`, {
    method: "POST", headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` },
    body: JSON.stringify(command === "invite"
      ? { ...(email && { email }), balance_usd: Number(balanceUsd), ref }
      : { user_id: userId, balance_usd: Number(balanceUsd), ref }),
  });
  data = await response.json();
} catch (error) {
  console.error(`No usable response from ${api} (${error.message}). The grant may already have landed; retry with --ref ${ref} to get the same link without granting twice.`);
  process.exit(1);
}
if (!response.ok) { console.error(`${data.error?.message ?? `HTTP ${response.status}`} (ref: ${ref})`); process.exit(1); }
const who = data.email ? `${data.email} (${data.user_id})` : data.user_id;
console.log(`${data.replayed ? "Same issuance replayed — nothing granted again" : data.account_created ? "NEW account created" : "EXISTING account topped up — not a fresh invite; balance and job history carry over"} for ${who}. Balance: $${data.balance_usd.toFixed(2)}. Ref: ${ref}`);
if (data.link_replaced) console.log(data.message ?? "The grant landed, but a newer invite replaced this link while granting, so this link no longer works. Use the newest link; do not grant again to fix the link.");
else if (data.emailed) console.log(`Invite emailed to ${data.email}.`);
else console.log(data.email ? `Send this to ${data.email}:\n\n${data.message}` : `Send this to them:\n\n${data.message}`);
