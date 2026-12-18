/**
 * Single source of truth for spyglass prices. The server is the financial
 * authority: the CLI displays what the estimate endpoint returns from here,
 * and the docs/landing numbers are guarded against these constants by the
 * docs consistency test. Change a price here and nowhere else.
 *
 * Money is integer microdollars (1 USD = 1,000,000) end to end, so an image
 * at US$0.002 never rounds through cents. Charging is per produced
 * frame/image, displayed to customers as time: video at the 1 FPS reference
 * density is US$6/hour = US$0.10/minute, so one produced video frame is
 * exactly US$6/3600. The deterministic rounding rule is
 * ceil(frames * 5000 / 3) microdollars — 3,600 frames settle at exactly
 * 6,000,000, never 6,001,200.
 */
export const PRICING = {
  currency: "USD",
  unit: "micro_usd",
  video_usd_per_hour_at_1fps: 6,
  video_usd_per_minute_at_1fps: 0.1,
  image_usd_per_1000: 2,
  image_micro: 2_000,
  discover_standalone_micro: 250_000, // US$0.25 flat per standalone execution
  discover_included_max_frames: 20, // included with annotate, up to this many sampled frames
  beta_grant_micro: 20_000_000, // US$20 free balance per invited account
} as const;

/**
 * The one prepaid top-up package sold through Stripe Checkout. The same
 * US$20 of balance is priced per payment rail: card in USD, Pix in BRL
 * (Pix only settles in BRL). PROPOSED PRICES, not yet confirmed by the
 * founders (2026-12-18): change them here and nowhere else, and re-check
 * the BRL price against the exchange rate before enabling live payments.
 * Amounts are in each currency's minor unit (cents/centavos), which is
 * what Stripe charges; the credited balance stays microdollars.
 */
export const TOPUP_PACKAGE = {
  package_id: "balance_usd_20",
  credit_micro: 20_000_000, // US$20 of processing balance
  card_amount_minor: 2_000, // US$20.00
  card_currency: "usd",
  pix_amount_minor: 9_900, // R$99.00
  pix_currency: "brl",
} as const;

/** Exact charge for produced video frames: ceil(frames * 5000 / 3) micro. */
export const videoFramesMicro = (frames: number) => Math.ceil((frames * 5000) / 3);
export const imagesMicro = (images: number) => images * PRICING.image_micro;
export const usd = (micro: number) => micro / 1_000_000;
/* Human display only, always in whole cents; JSON, ledger and prices stay exact
 * in microdollars. Which way to round depends on what the number promises:
 *   dollars      nearest cent: settled amounts and balances.
 *   dollarsCeil  up: estimates, reservations and "needs X". A quoted cost must
 *                still cover the job when sent back as the maximum.
 *   dollarsFloor down: a balance that is short, so it never looks like enough.
 * Same rule as cli/src/index.ts. */
const CENT = 10_000; // microdollars
/** Whole cents to text, by integer arithmetic. A non-zero amount that lands on
 *  zero cents reads "<$0.01", never "$0.00" (which would look free). */
const centsText = (cents: number, micro: number) => {
  if (cents === 0 && micro > 0) return "<$0.01";
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}$${(abs - (abs % 100)) / 100}.${String(abs % 100).padStart(2, "0")}`;
};
/** Cents at or below the amount (also for negative amounts). */
const centsBelow = (micro: number) => (micro - (((micro % CENT) + CENT) % CENT)) / CENT;
export const dollars = (micro: number) =>
  centsText(Math.sign(micro) * centsBelow(Math.abs(micro) + CENT / 2) || 0, micro);
export const dollarsCeil = (micro: number) => centsText(-centsBelow(-micro) || 0, micro);
export const dollarsFloor = (micro: number) => centsText(centsBelow(micro), micro);
