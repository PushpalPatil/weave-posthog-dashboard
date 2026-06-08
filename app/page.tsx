"use client";

import { useMemo, useState } from "react";
import {
  Radar,
  RadarChart,
  PolarGrid,
  PolarAngleAxis,
  PolarRadiusAxis,
  ResponsiveContainer,
} from "recharts";
import dashboard from "./data/dashboard.json";

// ---------- types matching app/data/dashboard.json ----------

interface Classification {
  category: string;
  significance: number;
  summary: string;
}
interface TopPR {
  number: number;
  title: string;
  mergedAt: string;
  type: string;
  substance: number;
  additions: number;
  deletions: number;
  issuesClosed: number;
  llm?: Classification;
}
interface Engineer {
  login: string;
  avatarUrl: string;
  mergedPRs: number;
  closedUnmerged: number;
  revertedPRs: number;
  reviewsGiven: number;
  substantiveReviews: number;
  activeWeeks: number;
  totalWeeks: number;
  subsystems: string[];
  medianMergeHours: number;
  totalSubstantiveLines: number;
  issuesClosed: number;
  raw: Record<FactorKey, number>;
  scores: Record<FactorKey, number>;
  topPRs: TopPR[];
}
interface WindowData {
  meta: { totalMerged: number; botPRs: number; humans: number; qualifying: number };
  engineers: Engineer[];
}

type FactorKey = "scope" | "reviews" | "breadth" | "mergeRate" | "consistency";

const FACTORS: { key: FactorKey; label: string; color: string; blurb: string }[] = [
  {
    key: "scope",
    label: "Shipping",
    color: "#818cf8",
    blurb:
      "Substance of merged work: PR type (feature/fix vs chore), size in non-generated lines, linked issues closed. Top PRs are graded 1–5 by Claude for true significance.",
  },
  {
    key: "reviews",
    label: "Reviews",
    color: "#34d399",
    blurb:
      "Reviews given on other people's merged PRs, weighted by substance: inline comments, written feedback, and changes-requested count more; empty approvals count little.",
  },
  {
    key: "breadth",
    label: "Breadth",
    color: "#fbbf24",
    blurb:
      "Distinct subsystems shipped to, weighted by file heat — touching files many other engineers also touch means core-path, load-bearing work.",
  },
  {
    key: "mergeRate",
    label: "Merge rate",
    color: "#38bdf8",
    blurb:
      "Share of opened PRs that landed: merged ÷ (merged + closed-unmerged). PRs later reverted are subtracted — shipped-then-rolled-back is not impact.",
  },
  {
    key: "consistency",
    label: "Consistency",
    color: "#fb7185",
    blurb: "Fraction of weeks in the window with at least one merged PR — sustained delivery beats a single burst.",
  },
];

const DEFAULT_WEIGHTS: Record<FactorKey, number> = {
  scope: 30,
  reviews: 25,
  breadth: 20,
  mergeRate: 15,
  consistency: 10,
};

const WINDOW_LABELS: Record<string, string> = { "90": "90 days", "180": "6 months", "365": "1 year" };

function composite(scores: Record<FactorKey, number>, weights: Record<FactorKey, number>): number {
  const wsum = FACTORS.reduce((s, f) => s + weights[f.key], 0) || 1;
  return FACTORS.reduce((s, f) => s + scores[f.key] * weights[f.key], 0) / wsum;
}

const fmtInt = (n: number) => n.toLocaleString("en-US");

// ---------- page ----------

export default function Page() {
  const windows = dashboard.windows as Record<string, WindowData>;
  const windowKeys = Object.keys(windows).sort((a, b) => Number(a) - Number(b));
  const [windowKey, setWindowKey] = useState(windowKeys[0]);
  const [weights, setWeights] = useState(DEFAULT_WEIGHTS);
  const [selected, setSelected] = useState<number | null>(0);
  const [showWeights, setShowWeights] = useState(false);
  // Lazy init: read the class the pre-paint script set; defaults to dark during SSG.
  const [dark, setDark] = useState(() =>
    typeof document === "undefined" ? true : document.documentElement.classList.contains("dark")
  );
  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("theme", next ? "dark" : "light");
    } catch {}
  };

  const win = windows[windowKey];
  const ranked = useMemo(
    () =>
      [...win.engineers]
        .map((e) => ({ ...e, total: composite(e.scores, weights) }))
        .sort((a, b) => b.total - a.total),
    [win, weights]
  );
  const top5 = ranked.slice(0, 5);
  const sel = selected === null ? null : top5[Math.min(selected, 4)];

  const radarData = sel
    ? FACTORS.map((f) => ({ factor: f.label, value: sel.scores[f.key] }))
    : [];

  return (
    <main className="flex min-h-screen w-full flex-col gap-3 px-6 py-4 text-slate-700 dark:text-slate-200">
      {/* header */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/png-hedgehog.png" alt="" className="h-10 w-10" />
          <div>
            <h1 className="text-2xl font-semibold text-slate-900 dark:text-white">
              PostHog · Most impactful engineers
            </h1>
            <p className="text-[13px] text-slate-500 dark:text-slate-400">
              {fmtInt(win.meta.totalMerged)} merged PRs analyzed ({fmtInt(win.meta.botPRs)} bot PRs excluded) ·{" "}
              {fmtInt(win.meta.humans)} human contributors, {fmtInt(win.meta.qualifying)} with ≥3 merged PRs · data as
              of {new Date(dashboard.fetchedAt).toUTCString().slice(0, 16)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border border-slate-300 dark:border-slate-700">
            {windowKeys.map((k) => (
              <button
                key={k}
                onClick={() => setWindowKey(k)}
                className={`px-3 py-1.5 text-[13px] font-medium transition-colors ${
                  k === windowKey
                    ? "bg-indigo-500 text-white"
                    : "bg-white text-slate-600 hover:bg-slate-100 dark:bg-slate-800/60 dark:text-slate-300 dark:hover:bg-slate-700"
                }`}
              >
                {WINDOW_LABELS[k] ?? `${k}d`}
              </button>
            ))}
          </div>
          <button
            onClick={() => setShowWeights((s) => !s)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300 dark:hover:bg-slate-700"
          >
            ⚖ Weights
          </button>
          <button
            onClick={toggleTheme}
            title={dark ? "Switch to light mode" : "Switch to dark mode"}
            suppressHydrationWarning
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/60 dark:hover:bg-slate-700"
          >
            {dark ? "☀️" : "🌙"}
          </button>
        </div>
      </header>

      {/* weight sliders */}
      {showWeights && (
        <div className="flex flex-wrap items-end gap-4 rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900/60">
          {FACTORS.map((f) => (
            <label key={f.key} className="flex flex-col gap-1 text-[13px]">
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full" style={{ background: f.color }} />
                {f.label} · <b>{weights[f.key]}%</b>
              </span>
              <input
                type="range"
                min={0}
                max={50}
                value={weights[f.key]}
                onChange={(e) => setWeights({ ...weights, [f.key]: Number(e.target.value) })}
                className="w-36 accent-indigo-500"
              />
            </label>
          ))}
          <button
            onClick={() => setWeights(DEFAULT_WEIGHTS)}
            className="rounded-md border border-slate-300 px-2 py-1 text-[13px] text-slate-500 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            Reset
          </button>
          <p className="max-w-xs text-[11px] leading-tight text-slate-400 dark:text-slate-500">
            Scores are percentile ranks (0–100) among the {fmtInt(win.meta.qualifying)} qualifying engineers; the total
            is the weighted average. Drag to see how the ranking responds.
          </p>
        </div>
      )}

      {/* top-5 card grid */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {top5.map((e, i) => {
          const isSel = sel?.login === e.login;
          return (
            <button
              key={e.login}
              onClick={() => setSelected(isSel ? null : i)}
              className={`flex flex-col gap-2.5 rounded-2xl border p-4 text-left transition-all ${
                isSel
                  ? "border-indigo-400 bg-indigo-50 shadow-lg shadow-indigo-500/10 dark:border-indigo-400/70 dark:bg-indigo-500/10"
                  : "border-slate-200 bg-white hover:border-slate-400 hover:shadow-md dark:border-slate-800 dark:bg-slate-900/60 dark:hover:border-slate-600"
              }`}
            >
              <div className="flex items-center gap-2.5">
                <span className="text-lg font-bold text-slate-300 dark:text-slate-600">#{i + 1}</span>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={e.avatarUrl} alt="" className="h-10 w-10 rounded-full" />
                <div className="min-w-0">
                  <div className="truncate text-[15px] font-semibold text-slate-900 dark:text-white">{e.login}</div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {e.mergedPRs} PRs · {e.substantiveReviews} reviews
                  </div>
                </div>
                <span className="ml-auto text-2xl font-bold text-indigo-500 dark:text-indigo-300">
                  {e.total.toFixed(0)}
                </span>
              </div>

              {/* factor breakdown bars */}
              <div className="flex flex-col gap-1">
                {FACTORS.map((f) => (
                  <div key={f.key} className="flex items-center gap-1.5" title={`${f.label}: ${e.scores[f.key]}/100 — ${f.blurb}`}>
                    <span className="w-16 shrink-0 text-[10px] text-slate-500 dark:text-slate-400">{f.label}</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${e.scores[f.key]}%`, background: f.color }}
                      />
                    </div>
                    <span className="w-6 shrink-0 text-right text-[10px] font-medium text-slate-600 dark:text-slate-300">
                      {e.scores[f.key]}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-auto text-[11px] text-slate-400 dark:text-slate-500">
                {isSel ? "▼ click to collapse" : "▶ click for full breakdown"}
              </div>
            </button>
          );
        })}
      </section>

      {/* expanded detail view */}
      {sel && (
        <section className="grid grid-cols-1 gap-4 rounded-2xl border border-slate-200 bg-white p-4 lg:grid-cols-[minmax(280px,1fr)_1.6fr] dark:border-slate-800 dark:bg-slate-900/60">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={sel.avatarUrl} alt="" className="h-12 w-12 rounded-full" />
              <div>
                <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{sel.login}</h2>
                <p className="text-[12px] text-slate-500 dark:text-slate-400">
                  {sel.mergedPRs} merged · {fmtInt(sel.totalSubstantiveLines)} substantive lines · {sel.issuesClosed}{" "}
                  issues closed · median merge{" "}
                  {sel.medianMergeHours < 48
                    ? `${Math.round(sel.medianMergeHours)}h`
                    : `${(sel.medianMergeHours / 24).toFixed(1)}d`}
                  {sel.revertedPRs > 0 && <span className="text-rose-500"> · {sel.revertedPRs} reverted</span>}
                </p>
              </div>
              <div className="ml-auto text-right">
                <div className="text-2xl font-bold text-indigo-500 dark:text-indigo-300">{sel.total.toFixed(1)}</div>
                <div className="text-[11px] text-slate-400 dark:text-slate-500">weighted score</div>
              </div>
            </div>
            <div className="h-48">
              <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 400, height: 180 }}>
                <RadarChart data={radarData} outerRadius="75%">
                  <PolarGrid stroke={dark ? "#334155" : "#cbd5e1"} />
                  <PolarAngleAxis dataKey="factor" tick={{ fill: dark ? "#94a3b8" : "#64748b", fontSize: 10 }} />
                  <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
                  <Radar dataKey="value" stroke="#818cf8" fill="#818cf8" fillOpacity={0.35} />
                </RadarChart>
              </ResponsiveContainer>
            </div>
            <div className="flex flex-col gap-1 text-[12px]">
              {FACTORS.map((f) => (
                <div key={f.key} className="flex items-center gap-2" title={f.blurb}>
                  <span className="inline-block h-2 w-2 rounded-sm" style={{ background: f.color }} />
                  <span className="w-24 text-slate-500 dark:text-slate-400">{f.label}</span>
                  <span className="font-semibold text-slate-900 dark:text-white">{sel.scores[f.key]}</span>
                  <span className="text-slate-400 dark:text-slate-500">/100</span>
                </div>
              ))}
              <div className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">
                ships to: {sel.subsystems.slice(0, 5).join(", ")}
              </div>
            </div>
          </div>

          <div>
            <h3 className="mb-1.5 text-[13px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Most significant work{" "}
              {sel.topPRs.some((p) => p.llm) && <span className="normal-case">· graded by Claude</span>}
            </h3>
            <ul className="flex flex-col gap-1.5">
              {sel.topPRs.slice(0, 5).map((pr) => (
                <li
                  key={pr.number}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/50"
                >
                  <div className="flex items-center gap-2">
                    {pr.llm && (
                      <span
                        className="rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-bold text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300"
                        title="Significance graded 1–5 by Claude from the PR title, description, and changed files"
                      >
                        {pr.llm.significance}/5
                      </span>
                    )}
                    <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                      {pr.llm?.category ?? pr.type}
                    </span>
                    <a
                      href={`https://github.com/${dashboard.repo}/pull/${pr.number}`}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-[13px] font-medium text-slate-800 hover:text-indigo-600 hover:underline dark:text-slate-200 dark:hover:text-indigo-300"
                      title={pr.title}
                    >
                      {pr.title}
                    </a>
                    <span className="ml-auto shrink-0 text-[11px] text-slate-400 dark:text-slate-500">
                      +{fmtInt(pr.additions)}/−{fmtInt(pr.deletions)}
                    </span>
                  </div>
                  {pr.llm?.summary && (
                    <p className="mt-1 text-[12px] leading-snug text-slate-500 dark:text-slate-400">{pr.llm.summary}</p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      {/* methodology */}
      <details className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-[13px] text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
        <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300">
          How impact is calculated (click to expand)
        </summary>
        <div className="mt-2 flex flex-col gap-2 leading-relaxed">
          <p>
            Impact ≠ lines of code. Each engineer is scored on five factors; each factor is a{" "}
            <b>percentile rank (0–100)</b> among the {fmtInt(win.meta.qualifying)} engineers with ≥3 merged PRs in the
            window, then combined as a weighted average (adjustable via ⚖ Weights).
          </p>
          <ul className="flex flex-col gap-1.5">
            {FACTORS.map((f) => (
              <li key={f.key}>
                <b style={{ color: f.color }}>
                  {f.label} ({DEFAULT_WEIGHTS[f.key]}%)
                </b>{" "}
                — {f.blurb}
              </li>
            ))}
          </ul>
          <p>
            Excluded: bot and non-individual accounts ({fmtInt(win.meta.botPRs)} PRs), lockfile/snapshot/generated
            churn, and reverted PRs. Each top candidate&apos;s most significant PRs were independently graded by Claude
            (significance 1–5 plus a one-line rationale) — this both adjusts the Shipping factor and lets you validate
            the ranking against real work.
          </p>
        </div>
      </details>

      <footer className="text-center text-[11px] text-slate-400 dark:text-slate-600">
        Source: GitHub GraphQL API, {dashboard.repo} · scores are relative percentiles within this window, not absolute
        measures · built for the PostHog impact challenge
      </footer>
    </main>
  );
}
