# PostHog · Most Impactful Engineers

An interactive dashboard identifying the 5 most impactful engineers in [PostHog/posthog](https://github.com/PostHog/posthog), built for the PostHog impact challenge.

## Defining "impact"

Counting lines of code or commits rewards volume, not value. My definition: **impact is what the team would lose if this person disappeared** — work that lands, makes others better, and reaches the load-bearing parts of the codebase. That decomposes into five measurable factors:

| Factor | Weight | What it measures | How |
|---|---|---|---|
| **PR scope** | 30% | Is the work substantive? | PR type (feature/fix vs chore), size in *non-generated* lines (lockfiles, snapshots excluded), linked issues closed. Top candidates' top PRs are additionally graded 1–5 for true significance by Claude, which overrides the crude heuristic. |
| **Review thoroughness** | 25% | Do they make others better? | Reviews on *other people's* merged PRs, weighted by substance — inline comments, written feedback, and changes-requested count more; empty drive-by approvals count little. |
| **Cross-cutting breadth** | 20% | How far does their knowledge reach? | Distinct subsystems shipped to, weighted by *file heat* (how many other engineers touch the same files) — core-path work beats corner work. |
| **PR merge rate** | 15% | Does their work land? | merged ÷ (merged + closed-unmerged). PRs that later got reverted are subtracted from the numerator. |
| **Consistency** | 10% | Sustained or bursty? | Fraction of weeks in the window with ≥1 merged PR. |

Each factor is a **percentile rank (0–100)** among engineers with ≥3 merged PRs in the window; the total is a weighted average. Weights are adjustable live in the UI — drag the sliders and watch the ranking respond.

### Exclusions
- Bot accounts (dependabot, renovate, github-actions, posthog-bot, etc.) — counted and reported, not ranked
- Lockfile / snapshot / generated-file churn (doesn't count toward size or breadth)
- Reverted PRs (don't count as scope, subtract from merge rate)

### Why the LLM layer
Heuristics can't tell a risky data migration from a routine rename of the same line count. Claude reads each top candidate's most significant PRs (title, description, changed files) and grades significance 1–5 with a one-line rationale shown in the UI — so a busy engineering leader can **validate the ranking against real work** instead of trusting an opaque number.

## Architecture

```
scripts/fetch.ts     GitHub GraphQL → data/raw-{days}d.json   (date-chunked to beat the 1000-result search cap, checkpointed)
scripts/classify.ts  Claude grades top candidates' top PRs → data/classifications.json
scripts/score.ts     5 factors per engineer per window → app/data/dashboard.json (small, static)
app/page.tsx         single-page client dashboard; composite computed client-side (instant slider/window changes, no API calls at load)
```

The page ships only precomputed factor scores (~100 KB) — load time is static-page fast regardless of how many PRs were analyzed.

## Running

```bash
# .env: GITHUB_ACCESS_TOKEN, ANTHROPIC_API_KEY
bun scripts/fetch.ts --days 90   # ~10 min for 90 days (~7k PRs)
bun scripts/classify.ts          # ~1 min, ~60 Claude calls
bun scripts/score.ts             # instant
bun dev                          # http://localhost:3000
```

## Honest limitations (1.5h scope)

- Review data comes from reviews attached to merged PRs in-window; reviews on never-merged PRs aren't counted.
- File lists are capped at 60/PR (extrapolated conservatively for monster PRs).
- Percentiles are relative to this repo and window — a 90 in "scope" means top of *this* cohort, not an absolute measure.
- Issue triage, incident response, mentoring, and design-doc work are invisible to the GitHub PR graph and therefore to this analysis.
