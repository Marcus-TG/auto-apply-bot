/**
 * HTTP surface that n8n drives. Two kinds of endpoints:
 *   - Pipeline triggers (/run/*) — n8n's cron workflow calls these on a schedule.
 *   - Approval webhooks (/approval/*) — the Approve/Reject links in the review
 *     notification point here; n8n can also POST decisions to /approval/:id.
 *
 * Auth is a shared secret header (x-webhook-secret) for the trigger routes; the
 * approval GET links are unguessable UUIDs so they work as one-click email links.
 */
import { existsSync, appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { config } from "./config/index.js";
import { initSchema } from "./store/db.js";
import { jobs, scores, screens, refinements, compResearch, applications, approvals, submissions, events, followups } from "./store/repositories.js";
import { loadVariants, getVariant } from "./resume/selector.js";
import { tailorResume } from "./resume/tailor.js";
import { renderResumePdf, resumeIdentityFromProfile } from "./resume/render.js";
import { RenderedResume } from "./resume/model.js";
import { reviseCoverLetter } from "./coverletter/generator.js";
import {
  discover,
  scoreNewJobs,
  scrub,
  refine,
  tailorScoredJobs,
  tailorOneJob,
  submitApproved,
  runPipeline,
} from "./orchestrator/pipeline.js";
import { resolveApproval, sweepExpiredApprovals } from "./approval/index.js";
import { screenApplication } from "./scoring/screener.js";
import { laneFor } from "./scoring/lanes.js";
import { buildSweepQuery, processSweep, type SweepMessage } from "./followups/sweep.js";
import { cadenceBoard, cadenceFor, logFollowupSent } from "./followups/cadence.js";
import { matchStories } from "./stories/bank.js";
import { researchJobComp } from "./comp/research.js";

initSchema();
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

const baseUrl = () => config.env.publicBaseUrl || `http://localhost:${config.env.port}`;

function requireSecret(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.header("x-webhook-secret") !== config.env.webhookSecret) {
    res.status(401).json({ error: "bad secret" });
    return;
  }
  next();
}

app.get("/health", (_req, res) => res.json({ ok: true, dryRun: config.env.dryRun }));

// --- pipeline triggers (secret-guarded) ---
app.post("/run/discover", requireSecret, async (_req, res) => res.json(await discover()));
app.post("/run/score", requireSecret, async (_req, res) => res.json(await scoreNewJobs()));
app.post("/run/tailor", requireSecret, async (_req, res) => res.json(await tailorScoredJobs(baseUrl())));
app.post("/run/submit", requireSecret, async (_req, res) => res.json(await submitApproved()));
app.post("/run/all", requireSecret, async (_req, res) => res.json(await runPipeline(baseUrl())));
app.post("/run/sweep", requireSecret, (_req, res) => res.json({ expired: sweepExpiredApprovals() }));
app.post("/run/scrub", requireSecret, async (_req, res) => res.json(await scrub()));
app.post("/run/refine", requireSecret, async (_req, res) => res.json(await refine()));

// --- human review surface (job ids are content hashes; server is LAN-only) ---
const ARTIFACT_FILES = new Set(["resume.pdf", "cover-letter.txt", "resume.json"]);
app.get("/artifacts/:jobId/:file", (req, res) => {
  const { jobId, file } = req.params;
  if (!/^[0-9a-f]{16}$/.test(jobId) || !ARTIFACT_FILES.has(file)) {
    res.status(404).send("not found");
    return;
  }
  const path = resolve(process.cwd(), config.env.artifactsDir, jobId, file);
  if (!existsSync(path)) {
    res.status(404).send("not found");
    return;
  }
  res.sendFile(path);
});

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The live-view URL for a job the bot parked mid-application, if that browser
 * is probably still up. Remote sessions die on their own inactivity timeout,
 * so a link older than that window is stale and gets hidden rather than shown
 * as a dead button.
 */
/** Marks rows belonging to a career lane, so a low odds number reads as
 *  "different market, judged on its own floor" rather than "bad job". */
function laneBadge(job: { title: string; location: string | null }): string {
  const lane = laneFor(job);
  return lane
    ? ` <span class="pill info" title="${esc(lane.note ?? lane.label)}">${esc(lane.label)}</span>`
    : "";
}

function liveHandoff(jobId: string): { url: string; reason: string } | null {
  const ev = events.latestForJob(jobId, "live_view_handoff");
  const url = ev?.data.liveViewUrl;
  if (!ev || typeof url !== "string" || !url) return null;
  const ttlMs = (Number(ev.data.expiresInSeconds) || 0) * 1000;
  if (ttlMs && Date.now() - new Date(ev.at).getTime() > ttlMs) return null;
  return { url, reason: String(ev.data.reason ?? "paused for a human") };
}

app.get("/review/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  const score = scores.get(jobId);
  const application = applications.get(jobId);
  if (!job || !score || !application) {
    res.status(404).send("No reviewable application for this job.");
    return;
  }
  const approval = approvals.pendingForJob(jobId);
  const decide = approval
    ? `<a class="btn ok" href="${baseUrl()}/approval/${approval.id}/approve">Approve &amp; submit</a>
       <a class="btn no" href="${baseUrl()}/approval/${approval.id}/reject">Reject</a>
       <span class="muted">expires ${esc(approval.expires_at)}</span>`
    : `<span class="muted">No pending approval (status: ${esc(job.status)}).</span>`;
  const dims = score.dimensions
    .map((d) => `<tr><td>${esc(d.name)}</td><td><b>${d.score}</b></td><td>${esc(d.rationale)}</td></tr>`)
    .join("");

  // Employer-side screen (advisory): how the tailored page reads from the
  // hiring side. A warn is a "look closer before approving" flag, not a block.
  // Comp evidence + the salary-expectations answer to give on this job's form.
  const comp = compResearch.get(jobId);
  const VS_LABEL: Record<string, string> = {
    above: "above your floor", straddles: "straddles your floor", below: "BELOW your floor",
    no_floor: "no floor set in profile", unknown: "not comparable to your floor",
  };
  const compCard = comp
    ? `<div class="card"><h2>Compensation ${
        comp.rangeLow != null
          ? `${comp.rangeLow.toLocaleString("en-CA")}${comp.rangeHigh !== comp.rangeLow ? `–${comp.rangeHigh!.toLocaleString("en-CA")}` : ""} ${esc(comp.currency)}/yr`
          : "unknown"
      } <span class="pill ${comp.vsFloor === "below" ? "low" : comp.vsFloor === "straddles" ? "wait" : "info"}">${esc(comp.reliability)}</span></h2>
      <p>${esc(comp.basis)}${comp.rangeLow != null ? ` · ${esc(VS_LABEL[comp.vsFloor] ?? comp.vsFloor)}` : ""}</p>
      <p><b>If the form asks for salary expectations:</b> ${esc(comp.expectationAnswer)}</p>
      <p class="muted">Deterministic: posting text or Adzuna market mean, never a model guess. Your call on the form; this is the evidence.</p>
    </div>`
    : "";
  const screen = screens.get(jobId);
  const screenCard = screen
    ? `<div class="card"><h2>Employer screen ${
        screen.verdict === "warn" ? "⚠️ warn" : "✓ pass"
      } — ${screen.overall}/100</h2>
      <table>${screen.categories
        .map((c) => `<tr><td>${esc(c.name)}</td><td><b>${c.score}</b></td><td>${esc(c.evidence)}</td></tr>`)
        .join("")}</table>
      <p><b>Matched keywords on the page:</b> ${Math.round(screen.keywordCoverage * 100)}%</p>
      ${
        screen.missingMustHaves.length
          ? `<p><b>Stated requirements with no supporting line:</b> ${screen.missingMustHaves
              .map((m) => `<span class="tag">${esc(m)}</span>`)
              .join("")}</p>`
          : ""
      }
      ${screen.weakSpots.length ? `<p class="muted">${esc(screen.weakSpots.join(" · "))}</p>` : ""}
      <p class="muted">Advisory only: how a skeptical screener reads this page against the posting. It never blocks your decision.</p>
    </div>`
    : "";

  res.send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(job.title)} @ ${esc(job.company)}</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;background:#f5f5f4;color:#1c1917}
  main{max-width:900px;margin:0 auto;padding:16px}
  .card{background:#fff;border-radius:10px;padding:16px 20px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  h1{font-size:1.3rem;margin:0} h2{font-size:1rem;margin:0 0 8px}
  .muted{color:#78716c;font-size:.85rem}
  .btn{display:inline-block;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;margin-right:8px}
  .ok{background:#16a34a;color:#fff} .no{background:#dc2626;color:#fff}
  table{border-collapse:collapse;width:100%;font-size:.9rem}
  td{border-top:1px solid #e7e5e4;padding:6px 8px;vertical-align:top}
  pre{white-space:pre-wrap;font-family:Georgia,serif;font-size:.95rem;line-height:1.5}
  textarea{width:100%;font-family:Georgia,serif;font-size:.95rem;line-height:1.5;border:1px solid #d6d3d1;border-radius:8px;padding:10px;box-sizing:border-box}
  input[name="instruction"]{width:100%;padding:9px 10px;border:1px solid #d6d3d1;border-radius:8px;margin:8px 0 4px;box-sizing:border-box}
  form{margin:8px 0}
  iframe{width:100%;height:75vh;border:1px solid #d6d3d1;border-radius:8px;background:#fff}
  .tag{display:inline-block;background:#e7e5e4;border-radius:99px;padding:2px 10px;margin:2px;font-size:.8rem}
</style></head><body><main>
  <div class="card">
    <h1>${esc(job.title)} — ${esc(job.company)}</h1>
    <p class="muted">Fit <b>${score.overall}/100</b> · confidence ${score.confidence} · variant ${esc(application.variantId)} · <a href="${esc(job.url)}">posting ↗</a></p>
    <p>${esc(score.summary)}</p>
    <p>${decide}</p>
  </div>
  <div class="card"><h2>Score breakdown</h2><table>${dims}</table>
    <p><b>Strengths:</b> ${score.matchedKeywords.map((k) => `<span class="tag">${esc(k)}</span>`).join("")}</p>
    <p><b>Gaps:</b> ${score.gapKeywords.map((k) => `<span class="tag">${esc(k)}</span>`).join("")}</p>
  </div>
  ${compCard}
  ${screenCard}
  <div class="card"><h2>Cover letter</h2>
    <form method="POST" action="${baseUrl()}/review/${jobId}/letter">
      <textarea name="text" rows="16">${esc(application.coverLetterText)}</textarea>
      <button class="btn go" type="submit">Save edits</button>
    </form>
    <form method="POST" action="${baseUrl()}/review/${jobId}/letter/revise">
      <input name="instruction" placeholder="Tell the AI how to improve it, e.g. 'open with the GPU pooling story'" required>
      <button class="btn go" type="submit">Revise letter (takes ~30s)</button>
    </form>
  </div>
  <div class="card"><h2>Resume (as submitted)</h2>
    <iframe src="${baseUrl()}/artifacts/${jobId}/resume.pdf"></iframe>
    <p class="muted"><a href="${baseUrl()}/artifacts/${jobId}/resume.pdf">open PDF directly</a></p>
    <form method="POST" action="${baseUrl()}/review/${jobId}/resume/revise">
      <input name="instruction" placeholder="Direct the tailoring, e.g. 'prioritize monitoring bullets, drop the marketing one'" required>
      <button class="btn go" type="submit">Re-tailor resume (takes ~60s)</button>
    </form>
    <p class="muted">Re-tailoring re-selects bullets from your approved bank per your direction; it never writes new claims.</p>
  </div>
</main></body></html>`);
});

// The review board, three tabs:
//   queue    — cleared the score floor, waiting for a human skim
//   approved — materials approved, ready for the next apply session
//   sent     — submitted, with interview-pipeline tracking
const FOLLOWUP_STATUSES = ["applied", "no_response", "screening", "interview", "offer", "rejected"] as const;

app.get("/queue", (req, res) => {
  const tab = String(req.query.tab ?? "queue");

  // Pipeline progress: how much of what discovery pulled in has been through
  // the prefilter/scorer, and what's still waiting for the next cron pass.
  const sc = jobs.statusCounts();
  const inQueue = sc.discovered ?? 0;
  const filteredOut = sc.prefiltered_out ?? 0;
  const rejected = sc.rejected ?? 0;
  const total = Object.values(sc).reduce((a, b) => a + b, 0);
  const processed = total - inQueue;
  const passed = processed - filteredOut - rejected;
  const pct = total ? Math.round((processed / total) * 100) : 100;
  const progressStrip = `<div class="progress">
    <div class="bar"><div class="fill" style="width:${pct}%"></div></div>
    <span><b>${processed.toLocaleString()}</b> of <b>${total.toLocaleString()}</b> scored (${pct}%)${
      inQueue ? ` — <b>${inQueue.toLocaleString()}</b> in queue for the next pass` : ""
    }</span>
    <span class="muted">${filteredOut.toLocaleString()} filtered out · ${rejected.toLocaleString()} below floor · ${passed.toLocaleString()} passed</span>
  </div>`;

  const tabsNav = (counts: Record<string, number>) =>
    ["queue", "approved", "sent"]
      .map(
        (t) =>
          `<a class="tab${t === tab ? " active" : ""}" href="${baseUrl()}/queue?tab=${t}">${
            t[0]!.toUpperCase() + t.slice(1)
          } (${counts[t]})</a>`,
      )
      .join("");

  // Queue sort options. Materials-ready rows always float to the top so the next
  // review stays in view; the chosen sort applies within each band. Jobs the
  // refinement pass hasn't reached yet fall back to fit so fresh finds stay visible.
  type QueueRow = {
    job: ReturnType<typeof jobs.byStatus>[number];
    score: ReturnType<typeof scores.get>;
    odds: ReturnType<typeof refinements.get>;
  };
  const SORTS: Record<string, { label: string; cmp: (a: QueueRow, b: QueueRow) => number }> = {
    odds: {
      label: "Odds",
      cmp: (a, b) =>
        (b.odds?.odds ?? b.score!.overall) - (a.odds?.odds ?? a.score!.overall) ||
        b.score!.overall - a.score!.overall, // fit breaks odds ties
    },
    // The income lane scores below the general market by construction (it's a
    // pivot, so fit is lower and odds follow), which means a pure odds sort
    // buries the exact roles the lane exists to surface. This sort floats it.
    lane: {
      label: "Income lane first",
      cmp: (a, b) =>
        Number(!!laneFor(b.job)) - Number(!!laneFor(a.job)) ||
        (b.odds?.odds ?? b.score!.overall) - (a.odds?.odds ?? a.score!.overall) ||
        b.score!.overall - a.score!.overall,
    },
    fit: {
      label: "Fit",
      cmp: (a, b) => b.score!.overall - a.score!.overall || (b.odds?.odds ?? 0) - (a.odds?.odds ?? 0),
    },
    posted: {
      label: "Recently posted",
      cmp: (a, b) =>
        (b.job.postedAt ?? "").localeCompare(a.job.postedAt ?? "") ||
        (b.odds?.odds ?? 0) - (a.odds?.odds ?? 0),
    },
    found: {
      label: "Recently found",
      cmp: (a, b) =>
        b.job.discoveredAt.localeCompare(a.job.discoveredAt) ||
        (b.odds?.odds ?? 0) - (a.odds?.odds ?? 0),
    },
    company: {
      label: "Company A-Z",
      cmp: (a, b) => a.job.company.localeCompare(b.job.company) || (b.odds?.odds ?? 0) - (a.odds?.odds ?? 0),
    },
  };
  // Defaults to the income lane: a pure odds sort ranks the pivot roles last by
  // construction, which is what kept them invisible. Switch with the Sort chips.
  const sortKey = SORTS[String(req.query.sort ?? "")] ? String(req.query.sort) : "lane";
  const queueRows = [...jobs.byStatus("scored"), ...jobs.byStatus("awaiting_approval")]
    .map((j) => ({ job: j, score: scores.get(j.id), odds: refinements.get(j.id) }))
    .filter((r): r is QueueRow & { score: NonNullable<QueueRow["score"]> } => !!r.score)
    .sort(
      (a, b) =>
        Number(b.job.status === "awaiting_approval") - Number(a.job.status === "awaiting_approval") ||
        SORTS[sortKey]!.cmp(a, b),
    );
  // needs_human jobs sit here too: same queue, just applied by hand.
  const approvedRows = [...jobs.byStatus("approved"), ...jobs.byStatus("needs_human")]
    .map((j) => ({ job: j, score: scores.get(j.id), handoff: liveHandoff(j.id) }))
    .filter((r) => r.score);
  const sentRows = submissions.all().map((s) => ({
    sub: s,
    job: jobs.get(s.job_id),
    score: scores.get(s.job_id),
    followup: followups.get(s.job_id),
    cadence: cadenceFor(s.job_id, s.submitted_at),
  }));
  const counts = { queue: queueRows.length, approved: approvedRows.length, sent: sentRows.length };

  let body = "";
  if (tab === "approved") {
    body = approvedRows
      .map(
        ({ job, score, handoff }) => `<tr>
        <td><b>${score!.overall}</b></td>
        <td>${esc(job.company)}${job.status === "needs_human" ? ' <span class="muted">(manual)</span>' : ""}</td>
        <td><a href="${esc(job.url)}">${esc(job.title.trim())}</a></td>
        <td>${esc(job.location ?? "")}</td>
        <td>${
          handoff
            ? `<a class="btn go" href="${esc(handoff.url)}" target="_blank" title="${esc(handoff.reason)}">Take over</a> `
            : ""
        }<a class="btn go" href="${baseUrl()}/review/${job.id}">Materials</a>
            <a class="btn ok" href="${baseUrl()}/mark-sent/${job.id}">Mark sent</a>
            <a class="btn no" href="${baseUrl()}/reject-job/${job.id}?from=approved">Withdraw</a></td>
      </tr>`,
      )
      .join("");
    body = `<p class="muted">These submit in the next apply session. Rows tagged (manual) need a hand-filed
      application; use <b>Mark sent</b> after you submit one yourself. <b>Take over</b> opens the paused
      browser where the bot stopped (captcha or a question it wouldn't guess) so you can finish it there.</p>
      <table><tr><th>Fit</th><th>Company</th><th>Role</th><th>Location</th><th></th></tr>${body}</table>`;
  } else if (tab === "sent") {
    // Rejections sink below a divider so the live pipeline stays on top;
    // every row gets a colored status pill so screening/interview pop too.
    const PILL_CLASS: Record<string, string> = {
      applied: "wait", no_response: "wait", screening: "info", interview: "ok", offer: "ok", rejected: "low",
    };
    const active = sentRows.filter((r) => (r.followup?.status ?? "applied") !== "rejected");
    const dead = sentRows.filter((r) => (r.followup?.status ?? "applied") === "rejected");
    // Cadence nudge pill: your next outbound move, when one is due. "Sent it"
    // logs the follow-up (honor system) and restarts that row's clock.
    const CADENCE_PILL: Record<string, string> = { urgent: "low", due: "info", cold: "wait" };
    const row = ({ sub, job, followup, cadence }: (typeof sentRows)[number]) => {
      const status = followup?.status ?? "applied";
      const options = FOLLOWUP_STATUSES.map(
        (s) => `<option value="${s}"${status === s ? " selected" : ""}>${s.replace("_", " ")}</option>`,
      ).join("");
      const nudge =
        cadence && CADENCE_PILL[cadence.state]
          ? ` <span class="pill ${CADENCE_PILL[cadence.state]}" title="${esc(cadence.action ?? "2 nudges sent or stale; consider closing")}">${
              cadence.state === "cold" ? "cold" : `follow-up ${cadence.state}`
            }</span>${
              cadence.state === "cold"
                ? ""
                : ` <a class="btn go" href="${baseUrl()}/followup-sent/${sub.job_id}" title="I sent it — restart the clock">Sent it</a>`
            }`
          : "";
      return `<tr${status === "rejected" ? ' class="dead"' : ""}>
        <td>${esc(sub.submitted_at.slice(0, 10))}</td>
        <td>${esc(job?.company ?? "?")}</td>
        <td><a href="${esc(job?.url ?? "#")}">${esc(job?.title?.trim() ?? sub.job_id)}</a></td>
        <td><span class="pill ${PILL_CLASS[status] ?? "wait"}">${esc(status.replace("_", " "))}</span>${nudge}</td>
        <td><a href="${baseUrl()}/review/${sub.job_id}">materials</a></td>
        <td><form method="POST" action="${baseUrl()}/followup/${sub.job_id}" class="inline">
          <select name="status">${options}</select>
          <input name="note" placeholder="note (recruiter name, dates...)" value="${esc(followup?.note ?? "")}">
          <button class="btn go" type="submit">Save</button>
        </form></td>
      </tr>`;
    };
    body = active.map(row).join("");
    if (dead.length) {
      body += `<tr class="divider"><td colspan="6">Rejected (${dead.length})</td></tr>` + dead.map(row).join("");
    }
    body = `<p class="muted">${active.length} in play · ${dead.length} rejected</p>
      <table><tr><th>Sent</th><th>Company</th><th>Role</th><th>Status</th><th></th><th>Pipeline</th></tr>${body}</table>`;
  } else {
    const filter = String(req.query.f ?? "all");
    const readyCount = queueRows.filter((r) => r.job.status === "awaiting_approval").length;
    const chipCounts = {
      all: queueRows.length,
      ready: readyCount,
      unprepped: queueRows.length - readyCount,
      nogate: queueRows.filter((r) => r.odds && !r.odds.degreeGated).length,
    };
    const chips = (
      [
        ["all", "All"],
        ["ready", "Materials ready"],
        ["unprepped", "Needs prep"],
        ["nogate", "No degree gate"],
      ] as const
    )
      .map(
        ([f, label]) =>
          `<a class="chip${f === filter ? " active" : ""}" href="${baseUrl()}/queue?f=${f}&sort=${sortKey}">${label} (${chipCounts[f]})</a>`,
      )
      .join("");
    const sortChips = Object.entries(SORTS)
      .map(
        ([key, s]) =>
          `<a class="chip${key === sortKey ? " active" : ""}" href="${baseUrl()}/queue?f=${filter}&sort=${key}">${s.label}</a>`,
      )
      .join("");
    const shownRows =
      filter === "ready"
        ? queueRows.filter((r) => r.job.status === "awaiting_approval")
        : filter === "unprepped"
          ? queueRows.filter((r) => r.job.status !== "awaiting_approval")
          : filter === "nogate"
            ? queueRows.filter((r) => r.odds && !r.odds.degreeGated)
            : queueRows;
    body = shownRows
      .map(({ job, score, odds }) => {
        const ready = job.status === "awaiting_approval";
        const action = ready
          ? `<a class="btn go" href="${baseUrl()}/review/${job.id}">Review & decide</a>`
          : `<a class="btn go" href="${baseUrl()}/tailor-one/${job.id}">Prepare materials</a>
             <a class="btn no" href="${baseUrl()}/reject-job/${job.id}">Skip</a>`;
        const oddsCell = odds
          ? `<span class="pill ${odds.odds >= 65 ? "ok" : odds.odds >= 40 ? "wait" : "low"}" title="${esc(odds.reason)}">${odds.odds}</span>${
              odds.degreeGated ? ' <span class="pill low" title="hard degree requirement">🎓</span>' : ""
            }`
          : `<span class="muted">—</span>`;
        const edgeLine = odds ? `<div class="muted edge">${esc(odds.edge)}</div>` : "";
        return `<tr${ready ? ' class="ready"' : ""}>
        <td>${oddsCell}</td>
        <td><b>${score!.overall}</b></td>
        <td>${esc(job.company)}</td>
        <td><a href="${esc(job.url)}">${esc(job.title.trim())}</a>${laneBadge(job)}${edgeLine}</td>
        <td>${esc(job.location ?? "")}</td>
        <td><span class="pill ${ready ? "ok" : "wait"}">${ready ? "materials ready" : "needs prep"}</span></td>
        <td>${action}</td>
      </tr>`;
      })
      .join("");
    body = `<div class="chips">${chips}</div>
      <div class="chips"><span class="muted" style="margin-right:4px">Sort:</span>${sortChips}</div>
      <table><tr><th title="hire-odds rank from the refinement pass">Odds</th><th>Fit</th><th>Company</th><th>Role</th><th>Location</th><th>Status</th><th></th></tr>${body}</table>`;
  }

  res.send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Applications board</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;background:#f5f5f4;color:#1c1917}
  main{max-width:1100px;margin:0 auto;padding:16px}
  table{border-collapse:collapse;width:100%;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  th,td{border-top:1px solid #e7e5e4;padding:8px 10px;text-align:left;font-size:.9rem;vertical-align:top}
  th{background:#fafaf9}
  .btn{display:inline-block;padding:5px 10px;border-radius:6px;text-decoration:none;font-weight:600;font-size:.8rem;margin:1px;border:none;cursor:pointer}
  .go{background:#2563eb;color:#fff} .no{background:#e7e5e4;color:#44403c}
  .tab{display:inline-block;padding:8px 16px;border-radius:8px 8px 0 0;text-decoration:none;color:#44403c;font-weight:600}
  .tab.active{background:#fff;color:#1c1917;box-shadow:0 -1px 3px rgba(0,0,0,.06)}
  .muted{color:#78716c;font-size:.85rem}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.75rem;font-weight:600;white-space:nowrap}
  .pill.ok{background:#dcfce7;color:#166534} .pill.wait{background:#e7e5e4;color:#78716c} .pill.low{background:#fee2e2;color:#991b1b}
  .pill.info{background:#dbeafe;color:#1e40af}
  tr.dead td{background:#fafaf9;color:#a8a29e} tr.dead td a{color:#a8a29e}
  tr.dead .pill.low{background:#fee2e2;color:#b91c1c;opacity:.75}
  tr.divider td{background:#f5f5f4;color:#78716c;font-weight:600;font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;padding:6px 10px}
  .edge{font-size:.78rem;max-width:420px}
  tr.ready td{background:#f0fdf4}
  .chips{margin:10px 0}
  .chip{display:inline-block;padding:4px 12px;border-radius:999px;text-decoration:none;font-size:.8rem;font-weight:600;color:#44403c;background:#e7e5e4;margin-right:6px}
  .chip.active{background:#2563eb;color:#fff}
  form.inline{display:flex;gap:6px;align-items:center}
  form.inline input{flex:1;padding:5px 8px;border:1px solid #d6d3d1;border-radius:6px;min-width:120px}
  form.inline select{padding:5px;border:1px solid #d6d3d1;border-radius:6px}
  .progress{background:#fff;border-radius:10px;box-shadow:0 1px 3px rgba(0,0,0,.08);padding:10px 12px;margin:0 0 14px;font-size:.85rem;display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center}
  .progress .bar{flex-basis:100%;height:8px;background:#e7e5e4;border-radius:4px;overflow:hidden}
  .progress .fill{height:100%;background:#2563eb;border-radius:4px}
</style></head><body><main>
  <h1>Applications board</h1>
  ${progressStrip}
  <div>${tabsNav(counts)}</div>
  ${body}
</main></body></html>`);
});

// The user actually sent a follow-up (email/LinkedIn/whatever) — log it so the
// cadence clock restarts. Honor system: the bot never sends follow-ups itself.
app.get("/followup-sent/:jobId", (req, res) => {
  if (!submissions.has(req.params.jobId)) {
    res.status(400).send("not a submitted job");
    return;
  }
  logFollowupSent(req.params.jobId);
  res.redirect(`${baseUrl()}/queue?tab=sent`);
});

// Outbound-cadence board as JSON — the n8n digest appends `actionable` rows so
// due follow-ups surface in Discord alongside the inbound reply summary.
app.get("/followups/cadence", requireSecret, (_req, res) => res.json(cadenceBoard()));

// Update post-submission pipeline status from the Sent tab.
app.post("/followup/:jobId", (req, res) => {
  const { status, note } = req.body as { status?: string; note?: string };
  if (!submissions.has(req.params.jobId) || !FOLLOWUP_STATUSES.includes(status as never)) {
    res.status(400).send("bad followup");
    return;
  }
  followups.set(req.params.jobId, status as (typeof FOLLOWUP_STATUSES)[number], note?.trim() || null);
  res.redirect(`${baseUrl()}/queue?tab=sent`);
});

// Prepare materials for one job (async — tailoring takes ~2 min). The status
// guard inside tailorOneJob makes double-clicks harmless.
app.get("/tailor-one/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job || job.status !== "scored") {
    res.status(409).send(`Not tailorable (status: ${job?.status ?? "unknown"}). <a href="${baseUrl()}/queue">back</a>`);
    return;
  }
  void tailorOneJob(jobId, baseUrl());
  res.send(`<meta name="viewport" content="width=device-width, initial-scale=1">
    <h2>Preparing materials for ${job.title} @ ${job.company}</h2>
    <p>Resume + cover letter take about 2 minutes; a card will land in Discord and the
    <a href="${baseUrl()}/review/${jobId}">review page</a> will fill in.</p>
    <p><a href="${baseUrl()}/queue">← back to queue</a></p>`);
});

// Mark an approved/manual job as submitted by hand (outside the browser worker).
app.get("/mark-sent/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job || !["approved", "needs_human"].includes(job.status)) {
    res.status(409).send(`Not markable (status: ${job?.status ?? "unknown"}). <a href="${baseUrl()}/queue">back</a>`);
    return;
  }
  submissions.record(jobId, null);
  jobs.setStatus(jobId, "submitted");
  events.log({ jobId, kind: "submitted", data: { manual: true } });
  res.redirect(`${baseUrl()}/queue?tab=sent`);
});

// Skip a queued job / withdraw an approved one without submitting.
app.get("/reject-job/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job || !["scored", "approved", "awaiting_approval", "needs_human"].includes(job.status)) {
    res.status(409).send(`Not skippable (status: ${job?.status ?? "unknown"}). <a href="${baseUrl()}/queue">back</a>`);
    return;
  }
  jobs.setStatus(jobId, "rejected");
  events.log({ jobId, kind: "skipped_from_queue", data: { was: job.status } });
  res.redirect(`${baseUrl()}/queue${req.query.from === "approved" ? "?tab=approved" : ""}`);
});

// Verification-code inbox (the n8n "code courier" POSTs Greenhouse security
// codes here as they arrive by email). Waiting submit runs poll the file.
app.post("/verify-code", requireSecret, (req, res) => {
  const { code, subject } = req.body as { code?: string; subject?: string };
  if (!code || !/^[A-Za-z0-9]{6,12}$/.test(code)) {
    res.status(400).json({ error: "code must be 6-12 alphanumerics" });
    return;
  }
  const dir = resolve(process.cwd(), "data");
  mkdirSync(dir, { recursive: true });
  appendFileSync(
    resolve(dir, "verify-codes.jsonl"),
    JSON.stringify({ code, subject: subject ?? null, at: new Date().toISOString() }) + "\n",
  );
  res.json({ ok: true });
});

// Inbound-reply sweep (the n8n "reply sweep" workflow drives both endpoints
// daily: GET the Gmail query, search the inbox, POST the messages back).
app.get("/reply-sweep/query", requireSecret, (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 2, 1), 30);
  res.json({ query: buildSweepQuery(days) });
});

app.post("/reply-sweep", requireSecret, async (req, res) => {
  const { messages } = req.body as { messages?: SweepMessage[] };
  if (!Array.isArray(messages)) {
    res.status(400).json({ error: "messages array required" });
    return;
  }
  res.json(await processSweep(messages));
});

// Comp evidence for one job as JSON (apply-session reads it for the
// salary-expectations question). Researches on demand if the cron hasn't yet.
app.get("/comp/:jobId", async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "unknown job" });
    return;
  }
  let comp = compResearch.get(job.id);
  if (!comp) {
    const profile = JSON.parse(readFileSync(resolve(process.cwd(), "config/profile.json"), "utf8"));
    comp = await researchJobComp(job, {
      minSalary: Number(profile.preferences?.minSalary ?? 0),
      currency: profile.preferences?.salaryCurrency ?? "CAD",
    });
  }
  res.json(comp);
});

// STAR story matcher: bespoke behavioral questions ("tell us about a time...")
// get the best pre-approved stories from config/stories/, verbatim. Used by the
// apply-session skill and for interview prep; zero-LLM, selection only.
app.get("/stories/match", (req, res) => {
  const question = String(req.query.q ?? "").trim();
  if (!question) {
    res.status(400).json({ error: "q (the question) is required" });
    return;
  }
  const jobId = String(req.query.job ?? "");
  const job = jobId ? jobs.get(jobId) : undefined;
  const matches = matchStories(question, {
    context: job ? `${job.title} ${job.description.slice(0, 2000)}` : undefined,
    top: Math.min(Number(req.query.top) || 3, 10),
  });
  res.json({
    question,
    matches: matches.map((m) => ({
      id: m.story.id,
      title: m.story.title,
      tags: m.story.tags,
      source: m.story.source,
      score: m.score,
      answer: m.answer,
    })),
  });
});

// Applications ledger: every submitted application, newest first.
app.get("/applications", (_req, res) => {
  const rows = submissions.all().map((s) => {
    const job = jobs.get(s.job_id);
    const score = scores.get(s.job_id);
    return { ...s, job, score };
  });
  const table = rows
    .map(
      (r) => `<tr>
        <td>${esc(r.submitted_at)}</td>
        <td>${esc(r.job?.company ?? "?")}</td>
        <td><a href="${esc(r.job?.url ?? "#")}">${esc(r.job?.title?.trim() ?? r.job_id)}</a></td>
        <td>${r.score?.overall ?? ""}</td>
        <td><a href="${baseUrl()}/review/${r.job_id}">review</a> · <a href="${baseUrl()}/artifacts/${r.job_id}/resume.pdf">resume</a> · <a href="${baseUrl()}/artifacts/${r.job_id}/cover-letter.txt">letter</a></td>
        <td>${esc(r.confirmation ?? "")}</td>
      </tr>`,
    )
    .join("");
  res.send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Applications</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;background:#f5f5f4;color:#1c1917}
  main{max-width:1000px;margin:0 auto;padding:16px}
  table{border-collapse:collapse;width:100%;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  th,td{border-top:1px solid #e7e5e4;padding:8px 10px;text-align:left;font-size:.9rem;vertical-align:top}
  th{background:#fafaf9}
</style></head><body><main>
  <h1>Submitted applications (${rows.length})</h1>
  <table><tr><th>Submitted</th><th>Company</th><th>Role</th><th>Fit</th><th>Materials</th><th>Confirmation</th></tr>${table}</table>
</main></body></html>`);
});

// --- material editing: manual saves and AI-directed revisions ---
const backToReview = (res: express.Response, jobId: string) =>
  res.redirect(`${baseUrl()}/review/${jobId}`);

app.post("/review/:jobId/letter", (req, res) => {
  const jobId = req.params.jobId;
  const application = applications.get(jobId);
  const text = String((req.body as { text?: string }).text ?? "").trim();
  if (!application || text.length < 100) {
    res.status(400).send("Letter missing or too short; nothing saved.");
    return;
  }
  writeFileSync(application.coverLetterPath, text);
  applications.save({ ...application, coverLetterText: text });
  events.log({ jobId, kind: "letter_edited", data: { by: "human" } });
  backToReview(res, jobId);
});

app.post("/review/:jobId/letter/revise", async (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  const application = applications.get(jobId);
  const instruction = String((req.body as { instruction?: string }).instruction ?? "").trim();
  if (!job || !application || !instruction) {
    res.status(400).send("Missing job, application, or instruction.");
    return;
  }
  try {
    const profile = JSON.parse(readFileSync(resolve(process.cwd(), "config/profile.json"), "utf8"));
    const rendered = RenderedResume.parse(
      JSON.parse(readFileSync(application.resumeJsonPath, "utf8")),
    );
    const letter = await reviseCoverLetter(
      job, rendered, application.coverLetterText, instruction, profile.voice.sample,
      profile.identity.fullName,
    );
    applications.save({ ...application, coverLetterText: letter.text, coverLetterPath: letter.path });
    events.log({ jobId, kind: "letter_revised", data: { instruction } });
    backToReview(res, jobId);
  } catch (err) {
    res.status(500).send(`Revision failed: ${esc(String(err).slice(0, 300))}. <a href="${baseUrl()}/review/${jobId}">back</a>`);
  }
});

app.post("/review/:jobId/resume/revise", async (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  const application = applications.get(jobId);
  const score = scores.get(jobId);
  const instruction = String((req.body as { instruction?: string }).instruction ?? "").trim();
  if (!job || !application || !score || !instruction) {
    res.status(400).send("Missing job, application, score, or instruction.");
    return;
  }
  try {
    const profile = JSON.parse(readFileSync(resolve(process.cwd(), "config/profile.json"), "utf8"));
    const variants = loadVariants();
    const variant = getVariant(variants, application.variantId);
    const rendered = await tailorResume(job, variant, score, undefined, instruction);
    const { pdfPath, jsonPath } = await renderResumePdf(
      rendered,
      resumeIdentityFromProfile(profile.identity),
      jobId,
    );
    applications.save({ ...application, resumePath: pdfPath, resumeJsonPath: jsonPath });
    events.log({ jobId, kind: "resume_revised", data: { instruction } });
    // Refresh the employer screen so its card never describes a stale version.
    // Best-effort: a screen failure must not fail the human's edit.
    if (config.thresholds.screener.enabled) {
      await screenApplication(job, rendered, score).catch((err) =>
        events.log({ jobId, kind: "screen_error", data: { error: String(err) } }),
      );
    }
    backToReview(res, jobId);
  } catch (err) {
    res.status(500).send(`Re-tailor failed: ${esc(String(err).slice(0, 300))}. <a href="${baseUrl()}/review/${jobId}">back</a>`);
  }
});

// --- approval webhooks (one-click links from the notification) ---
app.get("/approval/:id/:decision", (req, res) => {
  const decision = req.params.decision;
  if (decision !== "approve" && decision !== "reject") {
    res.status(400).send("bad decision");
    return;
  }
  const result = resolveApproval(req.params.id, decision);
  if (!result) {
    res.status(410).send("This approval link is invalid or already used.");
    return;
  }
  res.send(
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<h2>${decision === "approve" ? "Approved" : "Rejected"}</h2>` +
      `<p>Job ${result.jobId} marked <b>${decision}d</b>. ` +
      (decision === "approve" ? "It will be submitted on the next apply session." : "It will not be submitted.") +
      `</p><p><a href="${baseUrl()}/queue">← Back to the board</a>` +
      (decision === "approve" ? ` · <a href="${baseUrl()}/queue?tab=approved">view approved</a>` : "") +
      `</p>`,
  );
});

// n8n can also POST a structured decision (e.g. from a Slack action) with a note.
app.post("/approval/:id", requireSecret, (req, res) => {
  const { decision, note } = req.body as { decision: "approve" | "reject" | "edit"; note?: string };
  const result = resolveApproval(String(req.params.id), decision, note);
  if (!result) {
    res.status(410).json({ error: "invalid or already-decided" });
    return;
  }
  res.json({ ok: true, jobId: result.jobId, decision });
});

app.listen(config.env.port, () => {
  console.log(`auto-apply-bot server on ${baseUrl()} (DRY_RUN=${config.env.dryRun})`);
});
