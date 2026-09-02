/**
 * Queue scrub: detect postings that closed while sitting in the pre-submit
 * queue (scored / awaiting_approval / approved / needs_human) and mark them
 * `skipped` so nobody preps materials for a dead job.
 *
 * Detection is CONSERVATIVE: a job is only closed on a definitive signal —
 * a 404/410 from the source's own API, absence from the source's live board,
 * or an explicit "no longer accepting" page. Network errors and ambiguity
 * leave the job untouched (better a stale row than a live job scrubbed).
 */
import { config } from "../config/index.js";
import { jobs, events } from "../store/repositories.js";
import type { JobPosting, JobStatus } from "../types/index.js";

const SCRUB_STATUSES: JobStatus[] = ["scored", "awaiting_approval", "approved", "needs_human"];

// Explicit closed-page phrasings; generic 200 pages without these stay open.
const CLOSED_SIGNATURES =
  /no longer (open|available|accepting|active)|position has been filled|job (posting )?(is )?closed|posting not found|job you (are looking for|requested).{0,40}(closed|not|found)|(job|posting|position|listing) (has|is) (now )?expired|this (job|posting) (has )?expired/i;

type Verdict = "open" | "closed" | "unknown";

/**
 * Some hosts answer a dead posting with a 200 REDIRECT to a generic page instead
 * of a 404. The final URL is the tell. Only patterns verified against live
 * dead postings belong here (see git history for the probes).
 */
export function closedByRedirect(finalUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(finalUrl);
  } catch {
    return false;
  }
  const host = u.hostname;
  // Greenhouse: closed job → board root with ?error=true.
  if (/greenhouse\.io$/.test(host) && u.searchParams.get("error") === "true") return true;
  // Workable: closed job → account root with ?not_found=true.
  if (host === "apply.workable.com" && u.searchParams.get("not_found") === "true") return true;
  // WeWorkRemotely: removed slug → homepage or a category page (job pages live under /remote-jobs/<slug>).
  if (host === "weworkremotely.com" && !/^\/remote-jobs\/[^/]+/.test(u.pathname)) return true;
  return false;
}

/**
 * API coordinates for the ATS check. Direct-board rows carry them in `raw`;
 * aggregator-sourced rows (builtin) only have the ATS URL, so derive them from
 * it — otherwise those rows can never get a definitive verdict.
 */
export function atsCoordinates(job: Pick<JobPosting, "ats" | "url" | "applyUrl" | "raw">): Record<string, string> {
  const raw = job.raw as Record<string, string | undefined>;
  const urls = [job.applyUrl, job.url].filter((u): u is string => !!u);
  const find = (rx: RegExp) => {
    for (const u of urls) {
      const m = rx.exec(u);
      if (m) return m;
    }
    return null;
  };
  switch (job.ats) {
    case "greenhouse": {
      if (raw.boardToken && raw.greenhouseId) return { boardToken: raw.boardToken, greenhouseId: raw.greenhouseId };
      const m = find(/greenhouse\.io\/(?:embed\/job_app\?for=([^&]+)&token=(\d+)|([^/]+)\/jobs\/(\d+))/);
      if (m) return { boardToken: m[1] ?? m[3]!, greenhouseId: m[2] ?? m[4]! };
      return {};
    }
    case "lever": {
      const m = find(/jobs\.lever\.co\/([^/]+)\/([0-9a-f-]{36})/);
      return m ? { handle: m[1]!, leverId: raw.leverId ?? m[2]! } : {};
    }
    case "ashby": {
      const m = find(/jobs\.ashbyhq\.com\/([^/?#]+)\/([0-9a-f-]{36})/);
      return {
        org: m ? decodeURIComponent(m[1]!) : "",
        ashbyId: raw.ashbyId ?? m?.[2] ?? "",
      };
    }
    case "workable": {
      const m = find(/apply\.workable\.com\/([^/?#]+)\/j\/([A-Z0-9]+)/i);
      return {
        account: raw.account ?? m?.[1] ?? "",
        shortcode: raw.workableShortcode ?? m?.[2] ?? "",
      };
    }
  }
  return {};
}

async function fetchStatus(
  url: string,
  opts: { timeoutMs?: number; maxBody?: number } = {},
): Promise<{ status: number; body: string; finalUrl: string } | null> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      headers: { accept: "application/json, text/html" },
    });
    // Page bodies are capped (we only regex them); JSON boards must NOT be
    // truncated or they fail to parse and the whole org reads as unknown.
    const body = res.ok ? (await res.text()).slice(0, opts.maxBody ?? 200_000) : "";
    return { status: res.status, body, finalUrl: res.url || url };
  } catch {
    return null;
  }
}

/** 404/410 → closed; other statuses (403, 5xx, timeouts) prove nothing. */
function verdictFromApi(r: { status: number } | null): Verdict {
  if (!r) return "unknown";
  if (r.status === 404 || r.status === 410) return "closed";
  if (r.status >= 200 && r.status < 300) return "open";
  return "unknown";
}

// Ashby's job pages are client-rendered, so page text is useless — instead pull
// each org's live board once (cached per run) and look for the posting id.
// The cache holds PROMISES so concurrent workers share one in-flight fetch per
// org instead of racing; boards are large (full descriptions for every job), so
// the fetch gets a generous timeout — a timeout here would null the whole org.
type BoardCache = Map<string, Promise<Set<string> | null>>;
async function ashbyVerdict(job: JobPosting, boardCache: BoardCache): Promise<Verdict> {
  const { org, ashbyId } = atsCoordinates(job);
  if (!org || !ashbyId) return "unknown";
  if (!boardCache.has(org)) {
    boardCache.set(
      org,
      fetchStatus(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(org)}`, {
        timeoutMs: 45_000,
        maxBody: Infinity, // boards run to several MB; a truncated board parses as nothing
      }).then((r) => {
        if (!r || r.status !== 200) return null; // board unreachable — prove nothing this run
        try {
          return new Set<string>(
            ((JSON.parse(r.body) as { jobs?: { id: string }[] }).jobs ?? []).map((j) => j.id),
          );
        } catch {
          return null;
        }
      }),
    );
  }
  const ids = await boardCache.get(org)!;
  if (!ids) return "unknown";
  return ids.has(ashbyId) ? "open" : "closed";
}

/** ATSes with a definitive API check. For these, "unknown" is a transient
 *  failure and must NEVER feed the age backstop. */
const VERIFIED_ATS = new Set(["greenhouse", "lever", "ashby", "workday", "smartrecruiters", "workable"]);
export function hasVerifier(job: Pick<JobPosting, "ats" | "url" | "applyUrl" | "raw">): boolean {
  if (!job.ats || !VERIFIED_ATS.has(job.ats)) return false;
  if (job.ats === "workday") {
    const raw = job.raw as Record<string, string | undefined>;
    return Boolean(raw.tenant && raw.wd && raw.site && raw.externalPath) ||
      /myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?[^/?#]+\/job\//.test(job.applyUrl ?? job.url);
  }
  if (job.ats === "smartrecruiters") {
    const raw = job.raw as Record<string, string | undefined>;
    return Boolean(raw.companyIdentifier && raw.smartrecruitersId);
  }
  return Object.values(atsCoordinates(job)).every(Boolean) && Object.keys(atsCoordinates(job)).length > 0;
}

/** Fallback for tenants whose detail GET 403s: exact-title search, then look
 *  for the posting's externalPath among the (relevance-ranked) top results. */
async function workdaySearchVerdict(
  tenant: string,
  wd: string,
  site: string,
  externalPath: string,
  title: string,
): Promise<Verdict> {
  try {
    const res = await fetch(
      `https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ searchText: title, limit: 20, offset: 0 }), // cxs caps limit at 20
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return "unknown";
    const data = (await res.json()) as { jobPostings?: { externalPath?: string }[] };
    return (data.jobPostings ?? []).some((p) => p.externalPath === externalPath)
      ? "open"
      : "closed";
  } catch {
    return "unknown";
  }
}

async function checkJob(job: JobPosting, ashbyBoards: BoardCache): Promise<Verdict> {
  const raw = job.raw as Record<string, string | undefined>;
  const coords = atsCoordinates(job);
  switch (job.ats) {
    case "greenhouse": {
      if (!coords.boardToken || !coords.greenhouseId) break;
      return verdictFromApi(
        await fetchStatus(
          `https://boards-api.greenhouse.io/v1/boards/${coords.boardToken}/jobs/${coords.greenhouseId}`,
        ),
      );
    }
    case "lever": {
      if (!coords.handle || !coords.leverId) break;
      return verdictFromApi(
        await fetchStatus(`https://api.lever.co/v0/postings/${coords.handle}/${coords.leverId}`),
      );
    }
    case "ashby":
      return ashbyVerdict(job, ashbyBoards);
    case "workable": {
      // Verified: 200 for a live posting, 404 once it closes.
      if (!coords.account || !coords.shortcode) break;
      return verdictFromApi(
        await fetchStatus(
          `https://apply.workable.com/api/v2/accounts/${encodeURIComponent(coords.account)}/jobs/${coords.shortcode}`,
        ),
      );
    }
    case "workday": {
      // Directly-discovered rows carry cxs coordinates in raw; aggregator-sourced
      // rows (builtin) only have the public URL, so derive them from it. The
      // public page 200s even for closed postings — only the cxs API is truthful.
      let { tenant, wd, site, externalPath } = raw;
      if (!tenant || !wd || !site || !externalPath) {
        const m = /^https:\/\/([^.]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)(\/job\/[^?#]+)/.exec(
          job.applyUrl ?? job.url,
        );
        if (m) [, tenant, wd, site, externalPath] = m;
      }
      if (!tenant || !wd || !site || !externalPath) break;
      const detail = await fetchStatus(
        `https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}${externalPath}`,
      );
      // Some tenants (TD, verified 2026-09-02) answer 403 — not 404 — for a
      // CLOSED posting's detail GET, and 403 is also what bot-blocking looks
      // like, so disambiguate through the POST search API (which those tenants
      // leave open): search responding without the posting's path → closed;
      // search failing → prove nothing.
      if (detail?.status === 403) {
        return workdaySearchVerdict(tenant, wd, site, externalPath, job.title);
      }
      return verdictFromApi(detail);
    }
    case "smartrecruiters": {
      if (!raw.companyIdentifier || !raw.smartrecruitersId) break;
      return verdictFromApi(
        await fetchStatus(
          `https://api.smartrecruiters.com/v1/companies/${raw.companyIdentifier}/postings/${raw.smartrecruitersId}`,
        ),
      );
    }
  }
  // Fallback for aggregator links and anything without API coordinates.
  const r = await fetchStatus(job.applyUrl ?? job.url);
  if (!r) return "unknown";
  if (r.status === 404 || r.status === 410) return "closed";
  if (closedByRedirect(r.finalUrl)) return "closed";
  if (r.status === 200 && CLOSED_SIGNATURES.test(r.body)) return "closed";
  return "unknown";
}

/**
 * Age backstop for rows with NO verifier (aggregator pages that 200 forever,
 * hosts with no API — see hasVerifier). A posting older than `staleAfterDays`
 * that is still only `scored` (no materials, no approval, nothing invested) is
 * parked as stale. Not proof of closure — logged as `posting_stale`, distinct
 * from `posting_closed`, and 0 disables it. Rows further along are never aged
 * out, and verifier-backed rows never are (their "unknown" is transient).
 */
export function isStale(
  job: Pick<JobPosting, "postedAt" | "discoveredAt"> & { status: string },
  staleAfterDays: number,
  now: Date = new Date(),
): boolean {
  if (!staleAfterDays || job.status !== "scored") return false;
  const anchor = Date.parse(job.postedAt ?? job.discoveredAt);
  if (Number.isNaN(anchor)) return false;
  return now.getTime() - anchor > staleAfterDays * 86_400_000;
}

export async function scrubQueue(): Promise<{
  checked: number;
  closed: number;
  stale: number;
  open: number;
  unknown: number;
}> {
  const queued = SCRUB_STATUSES.flatMap((s) => jobs.byStatus(s));
  const ashbyBoards: BoardCache = new Map();
  const staleAfterDays = config.thresholds.staleAfterDays;
  let closed = 0;
  let stale = 0;
  let open = 0;
  let unknown = 0;

  const concurrency = Math.max(1, Number(process.env.SCRUB_CONCURRENCY ?? 6));
  let next = 0;
  async function worker() {
    while (next < queued.length) {
      const job = queued[next++]!;
      const verdict = await checkJob(job, ashbyBoards);
      if (verdict === "closed") {
        closed++;
        jobs.setStatus(job.id, "skipped");
        events.log({ jobId: job.id, kind: "posting_closed", data: { was: job.status, ats: job.ats } });
      } else if (verdict === "open") {
        open++;
      } else if (!hasVerifier(job) && isStale(job, staleAfterDays)) {
        // No verifier exists AND old AND nothing invested: park it as stale.
        // (Verifier-backed rows that came back unknown had a transient failure
        // and stay put for the next run.)
        stale++;
        jobs.setStatus(job.id, "skipped");
        events.log({ jobId: job.id, kind: "posting_stale", data: { was: job.status, source: job.source, staleAfterDays } });
      } else {
        unknown++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queued.length) }, worker));
  events.log({ jobId: null, kind: "scrub_run", data: { checked: queued.length, closed, stale, open, unknown } });
  return { checked: queued.length, closed, stale, open, unknown };
}
