#!/usr/bin/env node
// Approve a beta request:  ADMIN_SECRET=... node api/admin.mjs invite person@example.com 20
// Talks to https://api.spyglass.run by default; set SPYGLASS_API only for a
// local dev server. The invite link it prints is always on the canonical
// host, wherever the request was sent.
// The amount is US dollars of free balance; 0 issues a new link without granting.
// An email that already has an account is refused, so a fresh invite can
// never silently land on someone's existing balance and history. Add
// --existing to top up that account and replace its link on purpose.
// Every run is a new issuance with its own ref, so a fresh invite for an
// email that already has an account is refused instead of quietly returning
// that account's link, and --existing always replaces the link. To retry the
// same issuance (same link, no second grant) pass its ref back explicitly.
// The ref is printed before the request is sent: if the response is lost,
// the grant may already have landed, and retrying with --ref is the only
// way to get the same link back without granting twice.
const [command, email, balanceUsd, ...flags] = process.argv.slice(2);
const api = process.env.SPYGLASS_API ?? "https://api.spyglass.run";
let existing = false, retryRef = null, valid = true;
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === "--existing") existing = true;
  else if (flags[i] === "--ref" && flags[i + 1]) retryRef = flags[++i];
  else valid = false;
}
if (command !== "invite" || !email || !/^\d+(\.\d{1,2})?$/.test(balanceUsd ?? "") || !process.env.ADMIN_SECRET || !valid) {
  console.error("usage: ADMIN_SECRET=... node api/admin.mjs invite <email> <balance_usd> [--existing] [--ref <ref>]");
  process.exit(2);
}
const ref = retryRef ?? `beta-${email.toLowerCase()}-${crypto.randomUUID()}`;
console.log(`Ref: ${ref}`);
console.log(`If the response is lost, retry this same issuance with --ref ${ref} (same link, no second grant) instead of running without --ref.`);
let response, data;
try {
  response = await fetch(`${api}/v1/admin/invites`, {
    method: "POST", headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` },
    body: JSON.stringify({ email, balance_usd: Number(balanceUsd), ref, ...(existing && { existing_account: true }) }),
  });
  data = await response.json();
} catch (error) {
  console.error(`No usable response from ${api} (${error.message}). The grant may already have landed; retry with --ref ${ref} to get the same link without granting twice.`);
  process.exit(1);
}
if (!response.ok) { console.error(`${data.error?.message ?? `HTTP ${response.status}`} (ref: ${ref})`); process.exit(1); }
console.log(`${data.replayed ? "Same issuance replayed — nothing granted again" : data.account_created ? "NEW account created" : "EXISTING account topped up — not a fresh invite; balance and job history carry over"} for ${data.email}. Balance: $${data.balance_usd.toFixed(2)}. Ref: ${ref}`);
if (data.link_replaced) console.log(data.message ?? "The grant landed, but a newer invite replaced this link while granting, so this link no longer works. Use the newest link; do not grant again to fix the link.");
else console.log(data.emailed ? `Invite emailed to ${data.email}.` : `Send this to ${data.email}:\n\n${data.message}`);
