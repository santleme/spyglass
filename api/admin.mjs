#!/usr/bin/env node
// Approve a beta request:  SPYGLASS_API=https://... ADMIN_SECRET=... node api/admin.mjs invite person@example.com 20
// The amount is US dollars of free balance; 0 reissues a link without granting.
// An email that already has an account is refused, so a fresh invite can
// never silently land on someone's existing balance and history. Add
// --existing to top up that account and replace its link on purpose.
const [command, email, balanceUsd, ...flags] = process.argv.slice(2);
const api = process.env.SPYGLASS_API ?? "http://127.0.0.1:8787";
if (command !== "invite" || !email || !/^\d+(\.\d{1,2})?$/.test(balanceUsd ?? "") || !process.env.ADMIN_SECRET ||
    flags.some((flag) => flag !== "--existing")) {
  console.error("usage: ADMIN_SECRET=... node api/admin.mjs invite <email> <balance_usd> [--existing]");
  process.exit(2);
}
// One grant per person per day: running this again the same day returns the same link.
const ref = `beta-${email.toLowerCase()}-${new Date().toISOString().slice(0, 10)}`;
const response = await fetch(`${api}/v1/admin/invites`, {
  method: "POST", headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` },
  body: JSON.stringify({ email, balance_usd: Number(balanceUsd), ref, ...(flags.includes("--existing") && { existing_account: true }) }),
});
const data = await response.json();
if (!response.ok) { console.error(data.error.message); process.exit(1); }
console.log(`${data.account_created ? "New account" : "Existing account"} for ${data.email}. Balance: $${data.balance_usd.toFixed(2)}.`);
console.log(data.emailed ? `Invite emailed to ${data.email}.` : `Send this to ${data.email}:\n\n${data.message}`);
