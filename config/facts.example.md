# Facts: the single source of truth about the candidate

Copy to `config/facts.md` and fill in. Every claim that appears on a resume,
in a cover letter, or in a redrafted bullet must be traceable to a fact line
here. Rules for any model drafting materials:

- You may rephrase, reorder, merge, and tighten claims that cite facts here.
- A NEW claim is allowed only if every part of it traces to a fact ID below,
  and the draft must cite that ID.
- Anything not covered here goes into a "needs a fact from the candidate"
  list, never into the draft itself.
- Facts under "Needs confirmation" are NOT usable until confirmed.

Fact IDs are stable: never renumber or reuse one. Add new facts at the end of
a section. Cite sources (variant bullet ids, project READMEs, profile.json).

## Identity

- `F-ID-01` Full name Jane Doe; Springfield, ST. Source: profile.json identity.

## Employment: Acme SaaS (Growth Marketing Lead)

- `F-ACME-01` Growth Marketing Lead at Acme SaaS, March 2021 to present. Source: variant JSONs.
- `F-ACME-02` Grew inbound signups 42% YoY by rebuilding the paid search and landing page funnel. Source: bullet acme-1.

## Needs confirmation (NOT usable until confirmed)

- `F-NC-01` The 42% YoY signup growth has no source beyond the bullet itself. Confirm the number and the measurement window.
