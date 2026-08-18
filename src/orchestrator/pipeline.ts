/**
 * The pipeline: the glue that walks jobs through the state machine. n8n calls
 * these functions over HTTP (see src/server.ts), or the CLI calls them directly.
 * Each stage is independently runnable so you can re-drive a single step.
 *
 *   discover → score → tailor → gate → (human) → submit
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "../config/index.js";
import { jobs, scores, screens, applications, events } from "../store/repositories.js";
import { runDiscovery } from "../discovery/index.js";
import { scoreJob, type CandidateProfile } from "../scoring/index.js";
import { screenApplication, retailorDirective } from "../scoring/screener.js";
import { loadVariants, variantSummaries, getVariant } from "../resume/selector.js";
import { tailorResume } from "../resume/tailor.js";
import { renderResumePdf, resumeIdentityFromProfile } from "../resume/render.js";
import { generateCoverLetter } from "../coverletter/generator.js";
import { requestApproval } from "../approval/index.js";
import { notifyN8n } from "../approval/notify.js";
import { submitApplication, buildApplicantFields } from "../apply/index.js";
import { refineQueuedJobs } from "../scoring/refine.js";
import { researchQueuedComp } from "../comp/research.js";
import { scrubQueue } from "./scrub.js";
import type { TailoredApplication } from "../types/index.js";

// Returns `any` because the profile JSON is user-authored and consumed by several
// modules with differing shapes (scoring, field-map, cover letter). Each validates
// what it needs.
function loadProfile(): any {
  // Prefer the real profile.json; fall back to the committed example.
  const candidates = ["config/profile.json", "config/profile.example.json"];
  for (const rel of candidates) {
    try {
      return JSON.parse(readFileSync(resolve(process.cwd(), rel), "utf8"));
    } catch {
      /* try next */
    }
  }
  throw new Error("No candidate profile found (config/profile.json).");
}

/** Stage 1: discover new postings. */
export async function discover() {
  return runDiscovery();
}

/** Stage 2: score everything currently in `discovered`.
 *
 * Runs SCORING_CONCURRENCY jobs at once (default 2). With a pooled
 * LOCAL_LLM_BASE_URL the round-robin then keeps every endpoint busy
 * simultaneously instead of alternating one call at a time. */
export async function scoreNewJobs() {
  const profile = loadProfile();
  const variants = loadVariants();
  const summaries = variantSummaries(variants);
  const pending = jobs.byStatus("discovered");
  const results: { jobId: string; lane?: string; filtered?: string }[] = [];

  const concurrency = Math.max(1, Number(process.env.SCORING_CONCURRENCY ?? 2));
  let next = 0;
  async function worker() {
    while (next < pending.length) {
      const job = pending[next++]!;
      try {
        const outcome = await scoreJob(job, profile, summaries);
        if (outcome.filtered) {
          jobs.setStatus(job.id, "prefiltered_out");
          events.log({ jobId: job.id, kind: "prefiltered", data: { reason: outcome.filtered } });
          results.push({ jobId: job.id, filtered: outcome.filtered });
          continue;
        }
        scores.save(outcome.score!, outcome.lane!);
        jobs.setStatus(job.id, outcome.lane === "reject" ? "rejected" : "scored");
        events.log({ jobId: job.id, kind: "scored", data: { overall: outcome.score!.overall, lane: outcome.lane } });
        results.push({ jobId: job.id, lane: outcome.lane });
      } catch (err) {
        jobs.setStatus(job.id, "failed");
        events.log({ jobId: job.id, kind: "score_error", data: { error: String(err) } });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  return results;
}

/** Tailor ONE scored job: materials + approval card. Status-guarded so
 *  concurrent calls (double clicks, overlapping runs) can't double-process. */
export async function tailorOneJob(
  jobId: string,
  baseUrl: string,
): Promise<{ jobId: string; lane?: string; error?: string }> {
  const job = jobs.get(jobId);
  if (!job || job.status !== "scored") {
    return { jobId, error: `not tailorable (status: ${job?.status ?? "missing"})` };
  }
  const score = scores.get(jobId);
  if (!score) return { jobId, error: "no score" };
  const profile = loadProfile();
  const variants = loadVariants();
  try {
    jobs.setStatus(jobId, "tailoring");
    const variant = getVariant(variants, score.recommendedVariant);
    let rendered = await tailorResume(job, variant, score);

    // Employer-side screen (advisory). A warn buys ONE re-tailor retry — still
    // pure bullet-bank selection, just directed at what the screen flagged —
    // and we keep whichever version screens better. A screen failure never
    // blocks tailoring; the job simply proceeds unscreened.
    let screen = null;
    if (config.thresholds.screener.enabled) {
      try {
        screen = await screenApplication(job, rendered, score);
        if (screen.verdict === "warn") {
          const directive = retailorDirective(screen);
          events.log({ jobId, kind: "screen_retailor", data: { directive } });
          const retailored = await tailorResume(job, variant, score, undefined, directive);
          const rescreen = await screenApplication(job, retailored, score);
          if (rescreen.overall >= screen.overall) {
            rendered = retailored;
            screen = rescreen;
          } else {
            // First version screened better; put its row back as the record.
            screens.save(screen);
          }
        }
      } catch (err) {
        events.log({ jobId, kind: "screen_error", data: { error: String(err) } });
      }
    }

    const { pdfPath, jsonPath } = await renderResumePdf(
      rendered,
      resumeIdentityFromProfile(profile.identity),
      jobId,
    );
    const letter = await generateCoverLetter(job, rendered, score, profile.identity, profile.voice.sample);

    const app: TailoredApplication = {
      jobId,
      variantId: variant.id,
      resumePath: pdfPath,
      resumeJsonPath: jsonPath,
      coverLetterPath: letter.path,
      coverLetterText: letter.text,
      createdAt: new Date().toISOString(),
    };
    applications.save(app);
    events.log({ jobId, kind: "tailored", data: { variant: variant.id } });

    if (score.lane === "auto") {
      if (screen?.verdict === "warn") {
        // Fail closed: materials the employer-screen flags never auto-submit.
        events.log({ jobId, kind: "screen_demoted_auto", data: { overall: screen.overall } });
      } else {
        // Mid-band + auto-apply enabled: skip the human gate, go straight to approved.
        jobs.setStatus(jobId, "approved");
        return { jobId, lane: "auto" };
      }
    }
    // review lane: create the approval request and notify.
    const card = requestApproval(job, baseUrl);
    await notifyN8n(card);
    return { jobId, lane: "review" };
  } catch (err) {
    // Back to `scored`, not `failed`: a failed tailor is retryable and the job
    // should stay visible on the queue board instead of silently vanishing.
    jobs.setStatus(jobId, "scored");
    events.log({ jobId, kind: "tailor_error", data: { error: String(err) } });
    return { jobId, error: String(err) };
  }
}

/** Stage 2b: drop queued jobs whose postings have closed. */
export async function scrub() {
  return scrubQueue();
}

/** Stage 2c: comp research, then hire-odds refinement over the review queue
 *  (comp first so the odds pass sees comp-vs-floor; see comp/research.ts). */
export async function refine() {
  const profile = loadProfile();
  const comp = await researchQueuedComp(profile);
  const odds = await refineQueuedJobs(profile);
  return { ...odds, comp };
}

/** Stage 3: tailor materials for scored jobs that are in an apply/review lane. */
export async function tailorScoredJobs(baseUrl: string) {
  const out: { jobId: string; lane: string }[] = [];
  for (const job of jobs.byStatus("scored")) {
    const res = await tailorOneJob(job.id, baseUrl);
    if (res.lane) out.push({ jobId: res.jobId, lane: res.lane });
  }
  return out;
}

/** Stage 4: submit everything currently `approved`. */
export async function submitApproved() {
  const profile = loadProfile();
  const fields = buildApplicantFields(profile);
  const approved = jobs.byStatus("approved");
  const out: { jobId: string; status: string; reason?: string }[] = [];

  for (const job of approved) {
    const app = applications.get(job.id);
    if (!app) continue;
    jobs.setStatus(job.id, "submitting");
    const result = await submitApplication(job, app, fields);
    if (result.status === "submitted") {
      jobs.setStatus(job.id, "submitted");
      out.push({ jobId: job.id, status: "submitted" });
    } else if (result.status === "needs_human") {
      jobs.setStatus(job.id, "needs_human");
      out.push({ jobId: job.id, status: "needs_human", reason: result.reason });
    } else {
      jobs.setStatus(job.id, "failed");
      out.push({ jobId: job.id, status: "failed", reason: result.error });
    }
  }
  return out;
}

/** Convenience: run the whole non-human portion end to end. */
export async function runPipeline(baseUrl: string) {
  const discovered = await discover();
  const scoredResults = await scoreNewJobs();
  const scrubbed = await scrub(); // after scoring so fresh jobs aren't wasted on dead postings
  const refined = await refine();
  const tailored = await tailorScoredJobs(baseUrl);
  const submitted = await submitApproved(); // submits auto-lane + any already-approved
  return { discovered, scored: scoredResults.length, scrubbed, refined, tailored: tailored.length, submitted };
}
