/**
 * Repositories: the ONLY place that knows SQL. Everything else speaks in domain
 * types. If you migrate to Postgres, this file is the blast radius.
 */
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import type {
  JobPosting,
  JobStatus,
  FitScore,
  TailoredApplication,
  ApprovalLane,
  ApprovalDecision,
  PipelineEvent,
} from "../types/index.js";

const now = () => new Date().toISOString();

// ---------- jobs ----------
export const jobs = {
  // Re-upserts refresh description/url/compensation, but an apply_url that
  // diverges from url is an operator override (resolved aggregator → real ATS)
  // and must survive the 6-hourly discovery cron.
  upsert(job: JobPosting): void {
    db()
      .prepare(
        `INSERT INTO jobs (id, source, ats, company, title, location, remote, url, apply_url,
            description, compensation, posted_at, discovered_at, status, raw, updated_at)
         VALUES (@id,@source,@ats,@company,@title,@location,@remote,@url,@applyUrl,
            @description,@compensation,@postedAt,@discoveredAt,'discovered',@raw,@updatedAt)
         ON CONFLICT(id) DO UPDATE SET
            description=excluded.description, url=excluded.url,
            apply_url=CASE
              WHEN jobs.apply_url IS NULL OR jobs.apply_url = jobs.url THEN excluded.apply_url
              ELSE jobs.apply_url
            END,
            compensation=excluded.compensation, updated_at=excluded.updated_at`,
      )
      .run({
        ...job,
        compensation: job.compensation ? JSON.stringify(job.compensation) : null,
        raw: JSON.stringify(job.raw),
        updatedAt: now(),
      });
  },

  setStatus(id: string, status: JobStatus): void {
    db()
      .prepare(`UPDATE jobs SET status=?, updated_at=? WHERE id=?`)
      .run(status, now(), id);
  },

  get(id: string): (JobPosting & { status: JobStatus }) | undefined {
    const row = db().prepare(`SELECT * FROM jobs WHERE id=?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToJob(row) : undefined;
  },

  byStatus(status: JobStatus): (JobPosting & { status: JobStatus })[] {
    return (db().prepare(`SELECT * FROM jobs WHERE status=?`).all(status) as Record<
      string,
      unknown
    >[]).map(rowToJob);
  },

  exists(id: string): boolean {
    return !!db().prepare(`SELECT 1 FROM jobs WHERE id=?`).get(id);
  },

  /** Posting URLs already stored for a source — lets adapters whose identity
   *  fields need a detail fetch (builtin) skip pages they've already seen. */
  urlsBySource(source: string): string[] {
    return (
      db().prepare(`SELECT url FROM jobs WHERE source=?`).all(source) as { url: string }[]
    ).map((r) => r.url);
  },

  /** Lightweight identity rows for the cross-source dupe index + repost signal. */
  identities(): {
    id: string;
    source: string;
    company: string;
    title: string;
    location: string | null;
    status: JobStatus;
    discovered_at: string;
  }[] {
    return db()
      .prepare(`SELECT id, source, company, title, location, status, discovered_at FROM jobs`)
      .all() as {
      id: string;
      source: string;
      company: string;
      title: string;
      location: string | null;
      status: JobStatus;
      discovered_at: string;
    }[];
  },

  /** Job count per status — the pipeline-progress numbers for the board. */
  statusCounts(): Record<string, number> {
    const rows = db().prepare(`SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`).all() as {
      status: string;
      n: number;
    }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  },
};

function rowToJob(r: Record<string, unknown>): JobPosting & { status: JobStatus } {
  return {
    id: r.id as string,
    source: r.source as JobPosting["source"],
    ats: (r.ats as string) ?? null,
    company: r.company as string,
    title: r.title as string,
    location: (r.location as string) ?? null,
    remote: r.remote as JobPosting["remote"],
    url: r.url as string,
    applyUrl: (r.apply_url as string) ?? null,
    description: r.description as string,
    compensation: r.compensation ? JSON.parse(r.compensation as string) : null,
    postedAt: (r.posted_at as string) ?? null,
    discoveredAt: r.discovered_at as string,
    raw: JSON.parse((r.raw as string) ?? "{}"),
    status: r.status as JobStatus,
  };
}

// ---------- scores ----------
export const scores = {
  save(score: FitScore, lane: ApprovalLane): void {
    db()
      .prepare(
        `INSERT OR REPLACE INTO scores
          (job_id, overall, confidence, dimensions, recommended_variant, summary,
           matched_keywords, gap_keywords, lane, model, scored_at)
         VALUES (@jobId,@overall,@confidence,@dimensions,@recommendedVariant,@summary,
           @matched,@gap,@lane,@model,@scoredAt)`,
      )
      .run({
        jobId: score.jobId,
        overall: score.overall,
        confidence: score.confidence,
        dimensions: JSON.stringify(score.dimensions),
        recommendedVariant: score.recommendedVariant,
        summary: score.summary,
        matched: JSON.stringify(score.matchedKeywords),
        gap: JSON.stringify(score.gapKeywords),
        lane,
        model: score.model,
        scoredAt: score.scoredAt,
      });
  },
  get(jobId: string): (FitScore & { lane: ApprovalLane }) | undefined {
    const r = db().prepare(`SELECT * FROM scores WHERE job_id=?`).get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      jobId: r.job_id as string,
      overall: r.overall as number,
      confidence: r.confidence as number,
      dimensions: JSON.parse(r.dimensions as string),
      recommendedVariant: r.recommended_variant as string,
      summary: r.summary as string,
      matchedKeywords: JSON.parse(r.matched_keywords as string),
      gapKeywords: JSON.parse(r.gap_keywords as string),
      lane: r.lane as ApprovalLane,
      model: r.model as string,
      scoredAt: r.scored_at as string,
    };
  },
};

// ---------- refinements ----------
export interface Refinement {
  jobId: string;
  odds: number;
  edge: string;
  degreeGated: boolean;
  competition: "low" | "medium" | "high";
  reason: string;
  model: string;
  refinedAt: string;
}

export const refinements = {
  save(r: Refinement): void {
    db()
      .prepare(
        `INSERT OR REPLACE INTO refinements
          (job_id, odds, edge, degree_gated, competition, reason, model, refined_at)
         VALUES (@jobId,@odds,@edge,@degreeGated,@competition,@reason,@model,@refinedAt)`,
      )
      .run({
        jobId: r.jobId,
        odds: r.odds,
        edge: r.edge,
        degreeGated: r.degreeGated ? 1 : 0,
        competition: r.competition,
        reason: r.reason,
        model: r.model,
        refinedAt: r.refinedAt,
      });
  },
  get(jobId: string): Refinement | undefined {
    const r = db().prepare(`SELECT * FROM refinements WHERE job_id=?`).get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      jobId: r.job_id as string,
      odds: r.odds as number,
      edge: r.edge as string,
      degreeGated: Boolean(r.degree_gated),
      competition: r.competition as Refinement["competition"],
      reason: r.reason as string,
      model: r.model as string,
      refinedAt: r.refined_at as string,
    };
  },
};

// ---------- screens (employer-side resume check, advisory) ----------
export interface Screen {
  jobId: string;
  overall: number;
  verdict: "pass" | "warn";
  /** Null only on rows written before variant versioning existed. */
  variantId: string | null;
  variantVersion: number | null;
  categories: { name: string; score: number; evidence: string }[];
  missingMustHaves: string[];
  weakSpots: string[];
  keywordCoverage: number;
  model: string;
  screenedAt: string;
}

export const screens = {
  save(s: Screen): void {
    db()
      .prepare(
        `INSERT OR REPLACE INTO screens
          (job_id, overall, verdict, variant_id, variant_version, categories,
           missing_must_haves, weak_spots, keyword_coverage, model, screened_at)
         VALUES (@jobId,@overall,@verdict,@variantId,@variantVersion,@categories,
                 @missing,@weak,@coverage,@model,@screenedAt)`,
      )
      .run({
        jobId: s.jobId,
        overall: s.overall,
        verdict: s.verdict,
        variantId: s.variantId,
        variantVersion: s.variantVersion,
        categories: JSON.stringify(s.categories),
        missing: JSON.stringify(s.missingMustHaves),
        weak: JSON.stringify(s.weakSpots),
        coverage: s.keywordCoverage,
        model: s.model,
        screenedAt: s.screenedAt,
      });
  },
  get(jobId: string): Screen | undefined {
    const r = db().prepare(`SELECT * FROM screens WHERE job_id=?`).get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      jobId: r.job_id as string,
      overall: r.overall as number,
      verdict: r.verdict as Screen["verdict"],
      variantId: (r.variant_id as string | null) ?? null,
      variantVersion: (r.variant_version as number | null) ?? null,
      categories: JSON.parse(r.categories as string),
      missingMustHaves: JSON.parse(r.missing_must_haves as string),
      weakSpots: JSON.parse(r.weak_spots as string),
      keywordCoverage: r.keyword_coverage as number,
      model: r.model as string,
      screenedAt: r.screened_at as string,
    };
  },
};

// ---------- comp research (deterministic per-job compensation evidence) ----------
export interface CompResearch {
  jobId: string;
  stated: { min: number | null; max: number | null; currency: string; period: "year" | "hour" } | null;
  market: { mean: number; count: number; query: { what: string; where: string | null } } | null;
  reliability: "stated" | "market" | "thin" | "unknown";
  /** Annualized band (hourly × 2080). */
  rangeLow: number | null;
  rangeHigh: number | null;
  currency: string;
  vsFloor: "above" | "straddles" | "below" | "no_floor" | "unknown";
  /** The salary-expectations answer to give on a form for this job. */
  expectationAnswer: string;
  basis: string;
  researchedAt: string;
}

export const compResearch = {
  save(c: CompResearch): void {
    db()
      .prepare(
        `INSERT OR REPLACE INTO comp_research
          (job_id, stated, market, reliability, range_low, range_high, currency,
           vs_floor, expectation_answer, basis, researched_at)
         VALUES (@jobId,@stated,@market,@reliability,@low,@high,@currency,@vsFloor,@answer,@basis,@researchedAt)`,
      )
      .run({
        jobId: c.jobId,
        stated: c.stated ? JSON.stringify(c.stated) : null,
        market: c.market ? JSON.stringify(c.market) : null,
        reliability: c.reliability,
        low: c.rangeLow,
        high: c.rangeHigh,
        currency: c.currency,
        vsFloor: c.vsFloor,
        answer: c.expectationAnswer,
        basis: c.basis,
        researchedAt: c.researchedAt,
      });
  },
  get(jobId: string): CompResearch | undefined {
    const r = db().prepare(`SELECT * FROM comp_research WHERE job_id=?`).get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      jobId: r.job_id as string,
      stated: r.stated ? JSON.parse(r.stated as string) : null,
      market: r.market ? JSON.parse(r.market as string) : null,
      reliability: r.reliability as CompResearch["reliability"],
      rangeLow: (r.range_low as number) ?? null,
      rangeHigh: (r.range_high as number) ?? null,
      currency: r.currency as string,
      vsFloor: r.vs_floor as CompResearch["vsFloor"],
      expectationAnswer: r.expectation_answer as string,
      basis: r.basis as string,
      researchedAt: r.researched_at as string,
    };
  },
};

// ---------- applications ----------
export const applications = {
  save(app: TailoredApplication): void {
    db()
      .prepare(
        `INSERT OR REPLACE INTO applications
          (job_id, variant_id, resume_path, resume_json_path, cover_letter_path, cover_letter_text, created_at)
         VALUES (@jobId,@variantId,@resumePath,@resumeJsonPath,@coverLetterPath,@coverLetterText,@createdAt)`,
      )
      .run(app);
  },
  get(jobId: string): TailoredApplication | undefined {
    const r = db().prepare(`SELECT * FROM applications WHERE job_id=?`).get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      jobId: r.job_id as string,
      variantId: r.variant_id as string,
      resumePath: r.resume_path as string,
      resumeJsonPath: r.resume_json_path as string,
      coverLetterPath: r.cover_letter_path as string,
      coverLetterText: r.cover_letter_text as string,
      createdAt: r.created_at as string,
    };
  },
};

// ---------- approvals ----------
export const approvals = {
  create(jobId: string, expiresAt: string): string {
    const id = randomUUID();
    db()
      .prepare(
        `INSERT INTO approvals (id, job_id, requested_at, expires_at) VALUES (?,?,?,?)`,
      )
      .run(id, jobId, now(), expiresAt);
    return id;
  },
  resolve(id: string, decision: ApprovalDecision, note?: string): string | undefined {
    const row = db().prepare(`SELECT job_id, decision FROM approvals WHERE id=?`).get(id) as
      | { job_id: string; decision: string | null }
      | undefined;
    if (!row || row.decision) return undefined; // unknown or already decided (idempotent)
    db()
      .prepare(`UPDATE approvals SET decision=?, decided_at=?, note=? WHERE id=?`)
      .run(decision, now(), note ?? null, id);
    return row.job_id;
  },
  /** The not-yet-decided approval for a job, if any (newest first). */
  pendingForJob(jobId: string): { id: string; expires_at: string } | undefined {
    return db()
      .prepare(
        `SELECT id, expires_at FROM approvals WHERE job_id=? AND decision IS NULL ORDER BY requested_at DESC LIMIT 1`,
      )
      .get(jobId) as { id: string; expires_at: string } | undefined;
  },
  expirePending(): { id: string; job_id: string }[] {
    const rows = db()
      .prepare(
        `SELECT id, job_id FROM approvals WHERE decision IS NULL AND expires_at < ?`,
      )
      .all(now()) as { id: string; job_id: string }[];
    for (const r of rows) {
      db().prepare(`UPDATE approvals SET decision='timeout', decided_at=? WHERE id=?`).run(now(), r.id);
    }
    return rows;
  },
};

// ---------- events (audit) ----------
export const events = {
  log(e: Omit<PipelineEvent, "at"> & { at?: string }): void {
    db()
      .prepare(`INSERT INTO events (job_id, kind, at, data) VALUES (?,?,?,?)`)
      .run(e.jobId ?? null, e.kind, e.at ?? now(), JSON.stringify(e.data ?? {}));
  },

  /** Most recent event of a kind for a job — e.g. the live-view handoff link. */
  latestForJob(jobId: string, kind: string): { at: string; data: Record<string, unknown> } | undefined {
    const r = db()
      .prepare(`SELECT at, data FROM events WHERE job_id=? AND kind=? ORDER BY at DESC LIMIT 1`)
      .get(jobId, kind) as { at: string; data: string } | undefined;
    return r ? { at: r.at, data: JSON.parse(r.data) as Record<string, unknown> } : undefined;
  },
};

// ---------- submissions (rate limit + idempotency) ----------
export const submissions = {
  record(jobId: string, confirmation: string | null): void {
    db()
      .prepare(`INSERT OR IGNORE INTO submissions (job_id, submitted_at, confirmation) VALUES (?,?,?)`)
      .run(jobId, now(), confirmation);
  },
  countLast24h(): number {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const r = db()
      .prepare(`SELECT COUNT(*) AS n FROM submissions WHERE submitted_at >= ?`)
      .get(since) as { n: number };
    return r.n;
  },
  has(jobId: string): boolean {
    return !!db().prepare(`SELECT 1 FROM submissions WHERE job_id=?`).get(jobId);
  },
  all(): { job_id: string; submitted_at: string; confirmation: string | null }[] {
    return db()
      .prepare(`SELECT job_id, submitted_at, confirmation FROM submissions ORDER BY submitted_at DESC`)
      .all() as { job_id: string; submitted_at: string; confirmation: string | null }[];
  },
};

// ---------- followups (post-submission pipeline tracking) ----------
export type FollowupStatus = "applied" | "no_response" | "screening" | "interview" | "offer" | "rejected";
export const followups = {
  set(jobId: string, status: FollowupStatus, note: string | null): void {
    db()
      .prepare(
        `INSERT INTO followups (job_id, status, note, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(job_id) DO UPDATE SET status=excluded.status, note=excluded.note, updated_at=excluded.updated_at`,
      )
      .run(jobId, status, note, now());
  },
  get(jobId: string): { status: FollowupStatus; note: string | null; updated_at: string } | undefined {
    return db().prepare(`SELECT status, note, updated_at FROM followups WHERE job_id=?`).get(jobId) as
      | { status: FollowupStatus; note: string | null; updated_at: string }
      | undefined;
  },
};
