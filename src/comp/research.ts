/**
 * Per-job compensation research (deterministic, no LLM).
 *
 * Why: the "salary expectations" question on application forms is a silent
 * screen-out when answered too high and an anchor when answered too low, and
 * it was being answered ad hoc. This module gives every queued job an
 * evidence-backed number BEFORE the apply session, plus an early "below your
 * floor" flag so tailoring effort isn't spent on roles that can't pay.
 *
 * Evidence, in order of reliability:
 *  1. stated   — comp the adapter parsed (job.compensation) OR a range/amount
 *                found in the posting prose (pay-transparency rules mean many
 *                Ontario/BC postings state it in the body, unparsed by APIs).
 *  2. market   — Adzuna's search endpoint returns a `mean` salary and `count`
 *                for (title, location); reused here as a market estimate.
 *                Needs the same ADZUNA_APP_ID/KEY the adzuna source uses.
 *  3. unknown  — nothing to go on; the form answer stays "open to discussion".
 *
 * Deliberately NOT done: scraping Glassdoor/Levels.fyi/Blind (bot-walled, and
 * thin for small Canadian employers) and any LLM guessing. Every number here
 * traces to the posting text or an API response.
 */
import { config } from "../config/index.js";
import { jobs, scores, compResearch, events, type CompResearch } from "../store/repositories.js";
import type { JobPosting } from "../types/index.js";

export type StatedComp = { min: number | null; max: number | null; currency: string; period: "year" | "hour" };

const CURRENCY_HINT: [RegExp, string][] = [
  [/\bCAD\b|C\$|\bCA\$/i, "CAD"],
  [/\bUSD\b|US\$/i, "USD"],
  [/£|\bGBP\b/i, "GBP"],
  [/€|\bEUR\b/i, "EUR"],
];

/** "$65,000 - $75,000", "$65k–$75k per year", "$28/hour", "70,000 CAD annually". */
export function extractStatedComp(text: string, defaultCurrency: string): StatedComp | null {
  const amt = String.raw`(?:\$|C\$|US\$|CA\$|£|€)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?`;
  const rangeRx = new RegExp(
    String.raw`${amt}\s?(?:-|–|—|to|and)\s?${amt}(?:\s?(?:CAD|USD|GBP|EUR|dollars))?\s?(?:/|per|an|a)?\s?(year|yr|annum|annually|hour|hr|hourly)?`,
    "gi",
  );
  const singleRx = new RegExp(
    String.raw`(?:\$|C\$|US\$|CA\$|£|€)\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k)?(?:\s?(?:CAD|USD|GBP|EUR))?\s?(?:/|per|an|a)\s?(year|yr|annum|annually|hour|hr|hourly)`,
    "gi",
  );
  const num = (s: string, k?: string) => Math.round(parseFloat(s.replace(/,/g, "")) * (k ? 1000 : 1));
  const periodOf = (p?: string): "year" | "hour" | null =>
    !p ? null : /hour|hr/i.test(p) ? "hour" : "year";
  const currency = CURRENCY_HINT.find(([rx]) => rx.test(text))?.[1] ?? defaultCurrency;

  for (const m of text.matchAll(rangeRx)) {
    const [, a, ak, b, bk, p] = m;
    const lo = num(a!, ak), hi = num(b!, bk);
    const period = periodOf(p) ?? (hi >= 1000 ? "year" : hi >= 15 ? "hour" : null);
    if (!period || lo > hi) continue;
    // Plausibility gates keep years ("2023 - 2025") and item counts out.
    if (period === "year" && (lo < 20_000 || hi > 500_000)) continue;
    if (period === "hour" && (lo < 15 || hi > 200)) continue;
    // Require an explicit money cue somewhere in the match unless a period is stated.
    if (!p && !/[$£€]/.test(m[0]!)) continue;
    return { min: lo, max: hi, currency, period };
  }
  for (const m of text.matchAll(singleRx)) {
    const [, a, ak, p] = m;
    const v = num(a!, ak);
    const period = periodOf(p)!;
    if (period === "year" && (v < 20_000 || v > 500_000)) continue;
    if (period === "hour" && (v < 15 || v > 200)) continue;
    return { min: v, max: v, currency, period };
  }
  return null;
}

/** The adapter's structured comp, if it looks like a real salary; else null. */
export function plausibleAdapterComp(c: JobPosting["compensation"]): StatedComp | null {
  if (!c || (c.min == null && c.max == null)) return null;
  const period: "year" | "hour" = c.period === "hour" ? "hour" : "year";
  const lo = c.min ?? c.max!, hi = c.max ?? c.min!;
  if (lo > hi) return null;
  if (period === "year" && (lo < 20_000 || hi > 500_000)) return null;
  if (period === "hour" && (lo < 15 || hi > 200)) return null;
  return { min: c.min, max: c.max, currency: c.currency, period };
}

/** Hourly → annual at 2080h so everything compares on one scale. */
export const annualize = (v: number, period: "year" | "hour" | "unknown") => (period === "hour" ? v * 2080 : v);

export interface MarketEstimate {
  mean: number;
  count: number;
  query: { what: string; where: string | null };
}

/** Title de-noised for a market query: strip level/remote/parenthetical junk. */
export function marketQueryTitle(title: string): string {
  return title
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\b(remote|hybrid|on-?site|contract|full[- ]time|part[- ]time|temporary|permanent|urgent|immediate|hiring)\b/gi, " ")
    .replace(/[|/,-].*$/, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** City-ish token from a location string ("Toronto, ON, Canada" → "Toronto"). */
export function marketQueryWhere(location: string | null): string | null {
  if (!location) return null;
  const first = location.split(/[,;|/]/)[0]!.trim();
  if (!first || /remote|anywhere|canada|united states|usa|worldwide/i.test(first)) return null;
  return first;
}

export async function fetchMarketEstimate(title: string, location: string | null): Promise<MarketEstimate | null> {
  const { adzunaAppId, adzunaAppKey, adzunaCountry } = config.env;
  if (!adzunaAppId || !adzunaAppKey) return null;
  const what = marketQueryTitle(title);
  if (!what) return null;
  const where = marketQueryWhere(location);
  const params = new URLSearchParams({ app_id: adzunaAppId, app_key: adzunaAppKey, what, results_per_page: "1" });
  if (where) params.set("where", where);
  const res = await fetch(`https://api.adzuna.com/v1/api/jobs/${adzunaCountry}/search/1?${params}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { mean?: number; count?: number };
  if (!data.mean || !data.count) return null;
  return { mean: Math.round(data.mean), count: data.count, query: { what, where } };
}

/** The whole assessment from its inputs — pure, so it's testable without I/O. */
export function assessComp(
  stated: StatedComp | null,
  market: MarketEstimate | null,
  floor: { minSalary: number; currency: string },
): Omit<CompResearch, "jobId" | "researchedAt"> {
  const currency = stated?.currency ?? floor.currency;
  let low: number | null = null, high: number | null = null;
  let reliability: CompResearch["reliability"] = "unknown";
  let basis = "no compensation evidence in the posting; market lookup unavailable";

  if (stated) {
    low = annualize(stated.min ?? stated.max!, stated.period);
    high = annualize(stated.max ?? stated.min!, stated.period);
    reliability = "stated";
    basis = `stated in posting: ${stated.min === stated.max ? fmt(stated.min!) : `${fmt(stated.min!)}–${fmt(stated.max!)}`} ${stated.currency}${stated.period === "hour" ? "/hour" : "/year"}`;
  } else if (market) {
    // Adzuna's mean is over live postings for a similar title nearby; a ±12%
    // band around it is a defensible "market range" without pretending precision.
    low = Math.round(market.mean * 0.88);
    high = Math.round(market.mean * 1.12);
    reliability = market.count >= 10 ? "market" : "thin";
    basis = `Adzuna market mean ${fmt(market.mean)} over ${market.count} posting(s) for "${market.query.what}"${market.query.where ? ` near ${market.query.where}` : ""}`;
  }

  let vsFloor: CompResearch["vsFloor"] = "unknown";
  if (low != null && high != null) {
    if (!floor.minSalary) vsFloor = "no_floor";
    else if (currency !== floor.currency) vsFloor = "unknown";
    else if (high < floor.minSalary) vsFloor = "below";
    else if (low < floor.minSalary) vsFloor = "straddles";
    else vsFloor = "above";
  }

  // What to say when a form asks. Stated range: aim upper-middle of THEIR
  // number (they published it; asking the top reads as ignoring it). Market:
  // quote the band. Thin/unknown: stay open rather than anchor on noise.
  let expectationAnswer: string;
  if (reliability === "stated" && low != null && high != null) {
    const target = low === high ? low : Math.round(low + (high - low) * 0.7);
    expectationAnswer = `${fmt(roundTo(target, 1000))} ${currency} (within the posted range)`;
  } else if (reliability === "market" && low != null && high != null) {
    expectationAnswer = `${fmt(roundTo(low, 1000))}–${fmt(roundTo(high, 1000))} ${currency}, open to discussion`;
  } else {
    expectationAnswer = "Open to discussion";
  }

  return {
    stated,
    market,
    reliability,
    rangeLow: low,
    rangeHigh: high,
    currency,
    vsFloor,
    expectationAnswer,
    basis,
  };
}

const fmt = (n: number) => n.toLocaleString("en-CA");
const roundTo = (n: number, step: number) => Math.round(n / step) * step;

export async function researchJobComp(
  job: JobPosting,
  floor: { minSalary: number; currency: string },
): Promise<CompResearch> {
  // Adapter-parsed comp first, but only if it passes the same plausibility
  // gate as prose extraction (a mis-parsed "$152K" as 152 must not become
  // "stated" evidence); otherwise fall back to the posting text.
  const stated: StatedComp | null =
    plausibleAdapterComp(job.compensation) ?? extractStatedComp(job.description, floor.currency);
  const market = stated ? null : await fetchMarketEstimate(job.title, job.location).catch(() => null);
  const row: CompResearch = {
    jobId: job.id,
    ...assessComp(stated, market, floor),
    researchedAt: new Date().toISOString(),
  };
  compResearch.save(row);
  events.log({
    jobId: job.id,
    kind: "comp_researched",
    data: { reliability: row.reliability, low: row.rangeLow, high: row.rangeHigh, vsFloor: row.vsFloor },
  });
  return row;
}

/** Research every queued job that doesn't have a row yet. Runs before refine
 *  so the odds pass can see comp-vs-floor. */
export async function researchQueuedComp(profile: {
  preferences?: { minSalary?: number; salaryCurrency?: string };
}): Promise<{ researched: number; skipped: number; errors: number }> {
  const floor = {
    minSalary: Number(profile.preferences?.minSalary ?? 0),
    currency: profile.preferences?.salaryCurrency ?? "CAD",
  };
  const queued = [...jobs.byStatus("scored"), ...jobs.byStatus("awaiting_approval")].filter((j) => scores.get(j.id));
  const pending = queued.filter((j) => !compResearch.get(j.id));
  let researched = 0, errors = 0;
  for (const job of pending) {
    try {
      await researchJobComp(job, floor);
      researched++;
    } catch (err) {
      errors++;
      events.log({ jobId: job.id, kind: "comp_error", data: { error: String(err) } });
    }
  }
  return { researched, skipped: queued.length - pending.length, errors };
}
