# Fit scoring

Two stages, to keep quality high and token spend low.

## Stage 1 — deterministic prefilter (free)

`src/scoring/prefilter.ts`. Hard filters that need no LLM:

- excluded company / excluded keyword / missing must-have keyword
- onsite role outside your preferred locations
- stated max comp below your floor (same currency) — **missing comp is never a reject**

A job that fails here goes straight to `prefiltered_out`. No tokens spent.

## Stage 2 — LLM rubric score

`src/scoring/llm-scorer.ts`. Claude scores the survivor against a rubric, returning
JSON (forced via tool-use). The dimensions and their weights live in
`config/thresholds.json`:

```json
"weights": {
  "skills_match": 0.30,
  "domain_match": 0.20,
  "seniority_match": 0.20,
  "compensation_growth": 0.15,
  "culture_logistics": 0.15
}
```

The model returns a 0–100 per dimension with a rationale; **we compute the weighted
`overall` ourselves** (never trust the model's arithmetic). It also returns:

- `confidence` (0–1) — how sure it is; drives whether the auto lane is allowed.
- `recommendedVariant` — which resume variant fits best.
- `matchedKeywords` / `gapKeywords` — the honesty guardrail for tailoring.
- `summary` — the one-liner shown on the approval card.

### Cost controls
- The candidate profile + variant summaries + rubric are passed as **prompt-cached**
  context (identical on every job) — you pay for them roughly once per 5-minute window.
- Pre-scoring uses the cheap model (`MODEL_PREFILTER`, e.g. Haiku); generation and
  any finalist re-score use the strong model (`MODEL_GENERATION`).

## Stage 3 — employer-side screen (advisory, after tailoring)

`src/scoring/screener.ts`. The fit scorer judges the job against the candidate;
this judges the produced one-page resume against the job, the way an employer's
90-second screener would. It exists because selection can fail silently: the
tailor picks bullets, the renderer trims to one page, and nothing else checked
whether the surviving page actually makes the case.

Three categories (`requirements_coverage`, `evidence_strength`,
`tailoring_focus`), scored on the **generation** model with cited evidence (on a
small local model the screen collapses to one template score for every page and
stops discriminating, which defeats the point of a second opinion); the overall
(mean) and the pass/warn verdict are computed **in code**, plus a fully
deterministic `keywordCoverage` check (what fraction of the fit score's
matched keywords actually surface on the rendered page).

What a `warn` does — and everything it does is fail-safe:

- Buys **one** re-tailor retry, directed at what the screen flagged. Still pure
  selection from approved content: the tailor's only levers are which approved
  bullets show per role and in what order, which entries from the variant's
  fixed skills pool appear on the skills line and in what order, omitting a
  concurrent side role whose pool adds nothing (never an employer-held role,
  never below two roles), and the one-line summary. Role order stays reverse
  chronological. The screener's prompt lists exactly those levers so its notes
  are actionable; it can never add claims. The better-screening version wins.
- Annotates the approval card and the `/review` page so the human looks closer.
- Demotes an `auto`-lane job to `review` (a flagged resume never auto-submits).

Each screen records which variant produced the page and that variant's
`version` (from `config/resume-variants/*.json`; bump it on any approved
content change), so screen scores stay comparable per variant version over
time — the raw material for judging whether a base variant is consistently
weak. Fact grounding for any future redraft of variant content lives in
`config/facts.md`: every new resume claim must be traceable to a fact line
there, and its "Needs confirmation" section is unusable until the human
confirms it.

It never blocks the human gate, and a screener error just logs `screen_error`
and lets the job proceed unscreened. Config: `screener.enabled` /
`screener.floor` in `config/thresholds.json` (defaults `true` / `40`). The floor
is calibrated for the generation model, which scores a page that supports the
core asks 55-80, a partial fit 40-55 and an off-lane page 10-35; it is a
useful leak detector for fit-scorer false positives (a sales or Ruby posting
that cleared the fit floor screens at 8-30).

## Compensation research (deterministic, per queued job)

`src/comp/research.ts`. The "salary expectations" form question is a silent
screen-out when answered too high and an anchor when too low, so every queued
job gets evidence before the apply session:

1. **stated** — comp the adapter parsed, or a range/amount extracted from the
   posting prose (pay-transparency rules mean many Ontario/BC postings state it
   in the body; the regex is plausibility-gated so years, headcounts and budget
   figures don't match).
2. **market** — Adzuna's search endpoint returns a mean salary + posting count
   for (title, city); a ±12% band around it. `thin` when under 10 postings.
3. **unknown** — no evidence; the form answer stays "Open to discussion".

Output per job: annualized range, reliability tier, comparison to your
`preferences.minSalary` floor (`above` / `straddles` / `below` / `no_floor`),
and `expectationAnswer` — the number to state on a form (upper-middle of a
posted range; the band for a market estimate). Shown on the review page and
approval card, `GET /comp/:jobId` for the apply session, and passed to the
odds pass so below-floor roles rank down. Runs inside `/run/refine` before the
odds pass; no LLM anywhere in it. Not done on purpose: scraping
Glassdoor/Levels.fyi/Blind (bot-walled and thin for small Canadian employers).

## Refinement pass (hire-odds)

`src/scoring/refine.ts` re-ranks the review queue by realistic odds of getting
hired (hard gates, proof match, competition, seniority reach, freshness, the
observed track record — see the file header). It also carries the **repost
signal**: the pipeline's own discovery history is checked for earlier sightings
of the same (company, title), and a role seen posted before is flagged as
evergreen/ghost risk, which the odds model weighs under freshness.

## Tuning

- Raise `applyFloor` to be pickier about what's worth tailoring at all.
- Raise `reviewFloor` to auto-apply to more of the mid-band (only if
  `autoApplyEnabled` is true).
- Reweight dimensions to match what you actually care about — they need not sum to
  exactly 1 (the scorer normalizes).
