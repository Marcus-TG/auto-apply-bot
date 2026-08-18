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
`tailoring_focus`), scored on the cheap model with cited evidence; the overall
(mean) and the pass/warn verdict are computed **in code**, plus a fully
deterministic `keywordCoverage` check (what fraction of the fit score's
matched keywords actually surface on the rendered page).

What a `warn` does — and everything it does is fail-safe:

- Buys **one** re-tailor retry, directed at what the screen flagged. Still pure
  bullet-bank selection; the screen's advice can only change which approved
  bullets are shown, never add claims. The better-screening version wins.
- Annotates the approval card and the `/review` page so the human looks closer.
- Demotes an `auto`-lane job to `review` (a flagged resume never auto-submits).

It never blocks the human gate, and a screener error just logs `screen_error`
and lets the job proceed unscreened. Config: `screener.enabled` /
`screener.floor` in `config/thresholds.json` (defaults `true` / `60`).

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
