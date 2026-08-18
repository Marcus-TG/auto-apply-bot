/**
 * Outbound follow-up cadence (the counterpart of the inbound reply sweep).
 *
 * The sweep tells you what companies said; nothing told you when YOUR next move
 * is overdue — respond to a recruiter, send a post-interview thank-you, nudge a
 * silent application. This module computes that, deterministically, from state
 * we already track: followup status (sweep/human), submission date, and
 * `followup_sent` events the user logs after actually sending something.
 *
 * Honor-system by design (borrowed from career-ops): only follow-ups the user
 * logged count — the bot never sends mail and never assumes one was sent. The
 * timing model is also career-ops', adapted to ATS reality: most `applied`
 * submissions have no human to nudge, so applied-state nudges cap at 2 and the
 * row goes cold instead of nagging forever; the states where timing really
 * matters (screening, interview) get the tight windows.
 */
import { db } from "../store/db.js";
import { jobs, submissions, followups, events, type FollowupStatus } from "../store/repositories.js";

/** Timing rules in days. Tuned for ATS pipelines; see docs/APPROVAL-FLOW.md. */
export const CADENCE = {
  /** First nudge on a silent application, days after submitting (or last nudge). */
  appliedNudgeDays: 7,
  /** Nudges on a silent application before it's declared cold. */
  appliedMaxNudges: 2,
  /** A never-nudged silent application older than this is cold, not "due". */
  appliedStaleDays: 21,
  /** A live recruiter thread (screening) going quiet this long deserves a nudge. */
  screeningNudgeDays: 3,
  /** Thank-you / next-step note after an interview status change. */
  interviewThankyouDays: 1,
};

export type CadenceState = "none" | "waiting" | "due" | "urgent" | "cold";

export interface CadenceInput {
  status: FollowupStatus;
  /** submissions.submitted_at */
  submittedAt: string;
  /** followups.updated_at — last inbound/human status touch (null = never). */
  statusUpdatedAt: string | null;
  /** Latest user-logged `followup_sent` event (null = never). */
  lastActionAt: string | null;
  /** User-logged follow-ups so far. */
  actionCount: number;
}

export interface CadenceResult {
  state: CadenceState;
  /** What to do, when actionable; null otherwise. */
  action: string | null;
  dueAt: string | null;
}

const DAY = 86_400_000;
const later = (a: string, b: string | null) => (b && b > a ? b : a);
const plusDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString();

/** Pure cadence rule — all clock inputs explicit so it's trivially testable. */
export function computeCadence(input: CadenceInput, now: Date = new Date()): CadenceResult {
  const { status, submittedAt, statusUpdatedAt, lastActionAt, actionCount } = input;
  const nowIso = now.toISOString();

  // Terminal states: nothing to chase.
  if (status === "rejected" || status === "offer") return { state: "none", action: null, dueAt: null };

  if (status === "interview") {
    // Time-sensitive: a thank-you/next-step note the day after the interview
    // signal. An action logged after the status change clears it.
    const anchor = later(submittedAt, statusUpdatedAt);
    if (lastActionAt && lastActionAt > anchor) return { state: "waiting", action: null, dueAt: null };
    const dueAt = plusDays(anchor, CADENCE.interviewThankyouDays);
    return nowIso >= dueAt
      ? { state: "urgent", action: "Send the thank-you / next-step note", dueAt }
      : { state: "waiting", action: null, dueAt };
  }

  if (status === "screening") {
    // A live recruiter thread. Quiet for a few days → nudge it.
    const anchor = later(later(submittedAt, statusUpdatedAt), lastActionAt);
    const dueAt = plusDays(anchor, CADENCE.screeningNudgeDays);
    return nowIso >= dueAt
      ? { state: "due", action: "Nudge the recruiter thread", dueAt }
      : { state: "waiting", action: null, dueAt };
  }

  // applied / no_response: a silent application. Cap the chase — most ATS
  // submits have no human to reach, so this must quiet down on its own.
  if (actionCount >= CADENCE.appliedMaxNudges) {
    return { state: "cold", action: null, dueAt: null };
  }
  if (actionCount === 0 && nowIso >= plusDays(submittedAt, CADENCE.appliedStaleDays)) {
    // Never nudged and stale: assume a silent screen-out rather than nag forever.
    return { state: "cold", action: null, dueAt: null };
  }
  const anchor = lastActionAt ?? submittedAt;
  const dueAt = plusDays(anchor, CADENCE.appliedNudgeDays);
  return nowIso >= dueAt
    ? {
        state: "due",
        action: `Follow up on the application (${actionCount + 1} of ${CADENCE.appliedMaxNudges})`,
        dueAt,
      }
    : { state: "waiting", action: null, dueAt };
}

export interface CadenceRow extends CadenceResult {
  jobId: string;
  company: string;
  title: string;
  status: FollowupStatus;
  submittedAt: string;
}

function actionStats(jobId: string): { lastActionAt: string | null; actionCount: number } {
  const r = db()
    .prepare(`SELECT MAX(at) AS last, COUNT(*) AS n FROM events WHERE job_id=? AND kind='followup_sent'`)
    .get(jobId) as { last: string | null; n: number };
  return { lastActionAt: r.last, actionCount: r.n };
}

/** Cadence for one submitted job (undefined if the job row is gone). */
export function cadenceFor(jobId: string, submittedAt: string, now?: Date): CadenceRow | undefined {
  const job = jobs.get(jobId);
  if (!job) return undefined;
  const fu = followups.get(jobId);
  const stats = actionStats(jobId);
  const result = computeCadence(
    {
      status: fu?.status ?? "applied",
      submittedAt,
      statusUpdatedAt: fu?.updated_at ?? null,
      ...stats,
    },
    now,
  );
  return { jobId, company: job.company, title: job.title, status: fu?.status ?? "applied", submittedAt, ...result };
}

const STATE_ORDER: Record<CadenceState, number> = { urgent: 0, due: 1, cold: 2, waiting: 3, none: 4 };

/** The whole board: every submission with its cadence state, most pressing first. */
export function cadenceBoard(now?: Date): { items: CadenceRow[]; actionable: CadenceRow[] } {
  const items = submissions
    .all()
    .map((s) => cadenceFor(s.job_id, s.submitted_at, now))
    .filter((r): r is CadenceRow => !!r)
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || (a.dueAt ?? "").localeCompare(b.dueAt ?? ""));
  return { items, actionable: items.filter((r) => r.state === "urgent" || r.state === "due") };
}

/** Record that the user actually sent a follow-up (never called by the bot). */
export function logFollowupSent(jobId: string, note?: string): void {
  events.log({ jobId, kind: "followup_sent", data: { note: note ?? null } });
}
