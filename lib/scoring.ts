/**
 * Impact scoring engine — computes 5 factors per engineer from a raw PR snapshot.
 *
 * Factors (each percentile-normalized 0-100 across qualifying engineers):
 *  1. mergeRate    — does their work land? merged / (merged + closed-unmerged), reverts subtracted
 *  2. reviews      — review thoroughness on OTHERS' merged PRs (substance-weighted, rubber stamps discounted)
 *  3. scope        — substance of merged PRs (type, non-generated size, linked-issue demand; LLM significance when available)
 *  4. consistency  — fraction of weeks in the window with at least one merged PR
 *  5. breadth      — distinct subsystems shipped to, weighted by file heat (how many other authors touch those files)
 */

export const BOT_ACCOUNTS = new Set([
  "dependabot", "dependabot[bot]",
  "github-actions", "github-actions[bot]",
  "posthog-js-upgrader[bot]",
  "inkeep[bot]",
  "claude",
  "copilot",
  "renovate", "renovate[bot]",
  // Non-individual accounts found in the data: the shared org account and an
  // automated CI/test-maintenance app — neither is a rankable individual engineer.
  "posthog",
  "mendral-app",
]);

export function isBot(login: string): boolean {
  const l = login.toLowerCase();
  return (
    BOT_ACCOUNTS.has(l) ||
    l.endsWith("[bot]") ||
    l.endsWith("-bot") ||
    l === "posthog-bot" ||
    l === "(deleted)"
  );
}

// Files whose churn says nothing about engineering substance.
const GENERATED_RE =
  /(^|\/)(bun\.lock|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|poetry\.lock|uv\.lock|Cargo\.lock|requirements\.txt)$|\.(snap|ambr|svg|png|lockb)$|__snapshots__|schema\.(json|py)$|\.min\.(js|css)$/;

export interface RawPR {
  number: number;
  title: string;
  createdAt: string;
  mergedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  body: string;
  author: string;
  avatarUrl: string;
  labels: string[];
  files: { path: string; additions: number; deletions: number }[];
  filesTotal: number;
  reviews: { author: string; state: string; submittedAt: string; bodyLen: number; comments: number }[];
  reviewsTotal: number;
  closingIssues: { number: number; comments: number; reactions: number }[];
}

export interface RawSnapshot {
  repo: string;
  fetchedAt: string;
  merged: RawPR[];
  closedUnmerged: { number: number; author: string; closedAt: string }[];
}

export interface Classification {
  category: string; // feature | fix | refactor | infra | chore ...
  significance: number; // 1-5
  summary: string; // one-line "why it mattered"
}

// ---------- PR-type heuristics ----------

const TYPE_WEIGHTS: Record<string, number> = {
  feat: 1.0,
  perf: 0.95,
  fix: 0.8,
  refactor: 0.65,
  test: 0.45,
  docs: 0.3,
  ci: 0.3,
  build: 0.3,
  style: 0.25,
  chore: 0.2,
  revert: 0.05,
};

export function prType(pr: RawPR): string {
  const t = pr.title.toLowerCase();
  if (/^revert\b|^"?revert/.test(t)) return "revert";
  const m = t.match(/^(feat|fix|perf|refactor|chore|docs|test|ci|build|style)\b/);
  if (m) return m[1];
  // Label fallback
  const labels = pr.labels.map((l) => l.toLowerCase());
  if (labels.some((l) => l.includes("bug"))) return "fix";
  if (labels.some((l) => l.includes("feature") || l.includes("enhancement"))) return "feat";
  if (labels.some((l) => l.includes("chore") || l.includes("dependencies"))) return "chore";
  // Unprefixed PRs at PostHog are commonly substantive product work
  return "feat";
}

/** Lines changed in files that are not lockfiles/snapshots/generated. */
export function substantiveLines(pr: RawPR): number {
  if (pr.files.length === 0) return Math.min(pr.additions + pr.deletions, 2000);
  let lines = pr.files.reduce(
    (sum, f) => (GENERATED_RE.test(f.path) ? sum : sum + f.additions + f.deletions),
    0
  );
  // files list is capped at 60; extrapolate conservatively for monster PRs
  if (pr.filesTotal > pr.files.length && lines > 0) {
    lines = Math.round(lines * Math.min(2, pr.filesTotal / pr.files.length));
  }
  return lines;
}

/** Heuristic substance score for one merged PR (before LLM adjustment). */
export function prSubstance(pr: RawPR, cls?: Classification): number {
  const type = prType(pr);
  // LLM significance (1-5) overrides the crude type weight when available
  const typeWeight = cls ? (cls.significance / 5) * 1.1 : TYPE_WEIGHTS[type] ?? 0.6;
  const lines = substantiveLines(pr);
  if (lines === 0) return 0.05 * typeWeight; // pure lockfile/generated churn
  const sizeFactor = Math.log2(1 + Math.min(lines, 4000)) / Math.log2(4001); // 0..1, diminishing
  const issueBonus = pr.closingIssues.reduce(
    (s, i) => s + 0.15 + Math.min(0.3, (i.comments + i.reactions) * 0.02),
    0
  );
  return typeWeight * (0.35 + 0.65 * sizeFactor) + Math.min(0.6, issueBonus);
}

// ---------- Revert detection ----------

/** Returns map of original-PR-author -> count of their PRs that got reverted. */
export function findRevertedAuthors(merged: RawPR[]): Map<number, RawPR> {
  const byTitle = new Map<string, RawPR>();
  for (const pr of merged) byTitle.set(pr.title.toLowerCase().trim(), pr);
  const reverted = new Map<number, RawPR>(); // original PR number -> original PR
  for (const pr of merged) {
    const m = pr.title.match(/^revert\s+"(.+)"/i) || pr.title.match(/^revert:?\s+(.+)$/i);
    if (!m) continue;
    const orig = byTitle.get(m[1].toLowerCase().trim());
    if (orig && orig.number !== pr.number) reverted.set(orig.number, orig);
  }
  return reverted;
}

// ---------- Review weighting ----------

export function reviewWeight(r: { state: string; bodyLen: number; comments: number }): number {
  const substance = Math.min(1.5, r.comments * 0.25 + Math.min(1, r.bodyLen / 400));
  if (r.state === "CHANGES_REQUESTED") return 1.2 + substance;
  if (r.state === "COMMENTED") return 0.4 + substance;
  if (r.state === "APPROVED") return (r.comments === 0 && r.bodyLen < 30 ? 0.25 : 0.7) + substance;
  return 0;
}

// ---------- Aggregation ----------

export interface EngineerFactors {
  login: string;
  avatarUrl: string;
  // raw evidence
  mergedPRs: number;
  closedUnmerged: number;
  revertedPRs: number;
  reviewsGiven: number;
  substantiveReviews: number; // reviews with comments or real body
  activeWeeks: number;
  totalWeeks: number;
  subsystems: string[];
  medianMergeHours: number;
  totalSubstantiveLines: number;
  issuesClosed: number;
  // factor raw values (pre-normalization)
  raw: {
    mergeRate: number;
    reviews: number;
    scope: number;
    consistency: number;
    breadth: number;
  };
  // 0-100 percentile scores
  scores: {
    mergeRate: number;
    reviews: number;
    scope: number;
    consistency: number;
    breadth: number;
  };
  topPRs: {
    number: number;
    title: string;
    mergedAt: string;
    type: string;
    substance: number;
    additions: number;
    deletions: number;
    issuesClosed: number;
    llm?: Classification;
  }[];
}

function subsystemOf(path: string): string {
  const parts = path.split("/");
  // posthog/ backend is huge — use second level for finer granularity
  if (parts[0] === "posthog" && parts.length > 2) return `posthog/${parts[1]}`;
  if (parts[0] === "frontend" && parts.length > 3 && parts[1] === "src") return `frontend/${parts[2]}`;
  return parts.length > 1 ? parts[0] : "(root)";
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function percentileScores(values: Map<string, number>): Map<string, number> {
  const entries = [...values.entries()].sort((a, b) => a[1] - b[1]);
  const out = new Map<string, number>();
  const n = entries.length;
  entries.forEach(([login, v], i) => {
    // average rank for ties
    let lo = i;
    while (lo > 0 && entries[lo - 1][1] === v) lo--;
    let hi = i;
    while (hi < n - 1 && entries[hi + 1][1] === v) hi++;
    out.set(login, Math.round((((lo + hi) / 2) / Math.max(1, n - 1)) * 100));
  });
  return out;
}

export const MIN_MERGED_PRS = 3;

export function computeFactors(
  snapshot: RawSnapshot,
  windowDays: number,
  classifications: Record<string, Classification> = {},
  now: Date = new Date(snapshot.fetchedAt)
): { engineers: EngineerFactors[]; meta: { totalMerged: number; botPRs: number; humans: number; qualifying: number } } {
  const since = now.getTime() - windowDays * 24 * 3600 * 1000;
  const merged = snapshot.merged.filter((p) => new Date(p.mergedAt).getTime() >= since);
  const closedUn = snapshot.closedUnmerged.filter((p) => new Date(p.closedAt).getTime() >= since);

  const botPRs = merged.filter((p) => isBot(p.author)).length;
  const humanPRs = merged.filter((p) => !isBot(p.author));
  const reverted = findRevertedAuthors(humanPRs);

  // File heat: distinct human authors per file across the window
  const fileAuthors = new Map<string, Set<string>>();
  for (const pr of humanPRs) {
    for (const f of pr.files) {
      if (GENERATED_RE.test(f.path)) continue;
      let s = fileAuthors.get(f.path);
      if (!s) fileAuthors.set(f.path, (s = new Set()));
      s.add(pr.author);
    }
  }

  const totalWeeks = Math.max(1, Math.ceil(windowDays / 7));

  interface Acc {
    login: string;
    avatarUrl: string;
    prs: RawPR[];
    closedUn: number;
    reviewScore: number;
    reviewsGiven: number;
    substantiveReviews: number;
    weeks: Set<string>;
    subsystems: Map<string, number>;
    heatSamples: number[];
  }
  const acc = new Map<string, Acc>();
  const get = (login: string, avatarUrl = ""): Acc => {
    let a = acc.get(login);
    if (!a) {
      a = { login, avatarUrl, prs: [], closedUn: 0, reviewScore: 0, reviewsGiven: 0, substantiveReviews: 0, weeks: new Set(), subsystems: new Map(), heatSamples: [] };
      acc.set(login, a);
    }
    if (avatarUrl && !a.avatarUrl) a.avatarUrl = avatarUrl;
    return a;
  };

  for (const pr of humanPRs) {
    const a = get(pr.author, pr.avatarUrl);
    a.prs.push(pr);
    const weekIdx = Math.floor((new Date(pr.mergedAt).getTime() - since) / (7 * 24 * 3600 * 1000));
    a.weeks.add(String(Math.min(totalWeeks - 1, Math.max(0, weekIdx))));
    for (const f of pr.files) {
      if (GENERATED_RE.test(f.path)) continue;
      const sub = subsystemOf(f.path);
      a.subsystems.set(sub, (a.subsystems.get(sub) || 0) + 1);
      a.heatSamples.push(fileAuthors.get(f.path)?.size ?? 1);
    }
    // Reviews ON this PR credit the reviewers (not the author)
    for (const r of pr.reviews) {
      if (r.author === pr.author || isBot(r.author)) continue;
      const ra = get(r.author);
      ra.reviewScore += reviewWeight(r);
      ra.reviewsGiven += 1;
      if (r.comments > 0 || r.bodyLen >= 100 || r.state === "CHANGES_REQUESTED") ra.substantiveReviews += 1;
    }
  }
  for (const p of closedUn) {
    if (isBot(p.author)) continue;
    get(p.author).closedUn += 1;
  }

  // Qualifying engineers: enough merged work to be meaningfully ranked
  const candidates = [...acc.values()].filter((a) => a.prs.length >= MIN_MERGED_PRS);

  const rawMergeRate = new Map<string, number>();
  const rawReviews = new Map<string, number>();
  const rawScope = new Map<string, number>();
  const rawConsistency = new Map<string, number>();
  const rawBreadth = new Map<string, number>();

  const results: EngineerFactors[] = [];

  for (const a of candidates) {
    const revertedCount = a.prs.filter((p) => reverted.has(p.number)).length;
    const landed = a.prs.length - revertedCount;
    const mergeRate = landed / Math.max(1, a.prs.length + a.closedUn);

    const scope = a.prs.reduce((s, p) => {
      if (reverted.has(p.number)) return s; // reverted work doesn't count
      return s + prSubstance(p, classifications[String(p.number)]);
    }, 0);

    const consistency = a.weeks.size / totalWeeks;

    const distinctSubs = a.subsystems.size;
    const meanHeat = a.heatSamples.length ? a.heatSamples.reduce((s, x) => s + x, 0) / a.heatSamples.length : 1;
    const breadth = Math.log2(1 + distinctSubs) * (1 + Math.min(1.5, Math.log2(meanHeat)) * 0.35);

    rawMergeRate.set(a.login, mergeRate);
    rawReviews.set(a.login, a.reviewScore);
    rawScope.set(a.login, scope);
    rawConsistency.set(a.login, consistency);
    rawBreadth.set(a.login, breadth);

    const mergeHours = a.prs.map((p) => (new Date(p.mergedAt).getTime() - new Date(p.createdAt).getTime()) / 3600000);

    // Selection uses heuristic-only substance so the "top PRs" set is stable
    // across classification rounds; LLM grades are attached as annotation and
    // only adjust the aggregate scope factor above.
    const topPRs = [...a.prs]
      .map((p) => ({ pr: p, sub: prSubstance(p) }))
      .sort((x, y) => y.sub - x.sub)
      .slice(0, 5)
      .map(({ pr, sub }) => ({
        number: pr.number,
        title: pr.title,
        mergedAt: pr.mergedAt,
        type: prType(pr),
        substance: Math.round(sub * 100) / 100,
        additions: pr.additions,
        deletions: pr.deletions,
        issuesClosed: pr.closingIssues.length,
        llm: classifications[String(pr.number)],
      }));

    results.push({
      login: a.login,
      avatarUrl: a.avatarUrl,
      mergedPRs: a.prs.length,
      closedUnmerged: a.closedUn,
      revertedPRs: revertedCount,
      reviewsGiven: a.reviewsGiven,
      substantiveReviews: a.substantiveReviews,
      activeWeeks: a.weeks.size,
      totalWeeks,
      subsystems: [...a.subsystems.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([s]) => s),
      medianMergeHours: Math.round(median(mergeHours) * 10) / 10,
      totalSubstantiveLines: a.prs.reduce((s, p) => s + substantiveLines(p), 0),
      issuesClosed: a.prs.reduce((s, p) => s + p.closingIssues.length, 0),
      raw: {
        mergeRate: Math.round(mergeRate * 1000) / 1000,
        reviews: Math.round(a.reviewScore * 10) / 10,
        scope: Math.round(scope * 10) / 10,
        consistency: Math.round(consistency * 1000) / 1000,
        breadth: Math.round(breadth * 100) / 100,
      },
      scores: { mergeRate: 0, reviews: 0, scope: 0, consistency: 0, breadth: 0 },
      topPRs,
    });
  }

  const pMerge = percentileScores(rawMergeRate);
  const pReviews = percentileScores(rawReviews);
  const pScope = percentileScores(rawScope);
  const pCons = percentileScores(rawConsistency);
  const pBreadth = percentileScores(rawBreadth);

  for (const r of results) {
    r.scores = {
      mergeRate: pMerge.get(r.login) ?? 0,
      reviews: pReviews.get(r.login) ?? 0,
      scope: pScope.get(r.login) ?? 0,
      consistency: pCons.get(r.login) ?? 0,
      breadth: pBreadth.get(r.login) ?? 0,
    };
  }

  return {
    engineers: results,
    meta: {
      totalMerged: merged.length,
      botPRs,
      humans: acc.size,
      qualifying: candidates.length,
    },
  };
}

export const DEFAULT_WEIGHTS = {
  scope: 0.3,
  reviews: 0.25,
  breadth: 0.2,
  mergeRate: 0.15,
  consistency: 0.1,
};

export function composite(scores: EngineerFactors["scores"], weights = DEFAULT_WEIGHTS): number {
  const total =
    scores.scope * weights.scope +
    scores.reviews * weights.reviews +
    scores.breadth * weights.breadth +
    scores.mergeRate * weights.mergeRate +
    scores.consistency * weights.consistency;
  const wsum = weights.scope + weights.reviews + weights.breadth + weights.mergeRate + weights.consistency;
  return Math.round((total / wsum) * 10) / 10;
}
