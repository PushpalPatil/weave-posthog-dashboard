/**
 * Computes per-window engineer factors from raw snapshot(s) and writes the
 * small static JSON the dashboard imports.
 *
 * Usage: bun scripts/score.ts
 * Reads:  data/raw-365d.json if present (enables 90/180/365 windows),
 *         else data/raw-90d.json (90-day window only)
 *         data/classifications.json if present (LLM significance + summaries)
 * Writes: app/data/dashboard.json
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { computeFactors, type Classification, type RawSnapshot } from "../lib/scoring";

const TOP_N = 20; // candidates shipped to the client per window (sliders reshuffle within these)

function loadRaw(): { snapshot: RawSnapshot; windows: number[] } {
  if (existsSync("data/raw-365d.json")) {
    return { snapshot: JSON.parse(readFileSync("data/raw-365d.json", "utf8")), windows: [90, 180, 365] };
  }
  if (existsSync("data/raw-90d.json")) {
    return { snapshot: JSON.parse(readFileSync("data/raw-90d.json", "utf8")), windows: [90] };
  }
  console.error("No raw snapshot found. Run: bun scripts/fetch.ts --days 90");
  process.exit(1);
}

const { snapshot, windows } = loadRaw();
const classifications: Record<string, Classification> = existsSync("data/classifications.json")
  ? JSON.parse(readFileSync("data/classifications.json", "utf8"))
  : {};

console.log(`Raw snapshot: ${snapshot.merged.length} merged PRs, fetched ${snapshot.fetchedAt}`);
console.log(`Classifications: ${Object.keys(classifications).length} PRs`);

const out: Record<string, unknown> = {};
for (const days of windows) {
  const { engineers, meta } = computeFactors(snapshot, days, classifications);
  // Rank by default-weight composite for the shipped subset; client re-sorts with live weights
  const { composite, DEFAULT_WEIGHTS } = await import("../lib/scoring");
  const ranked = [...engineers].sort(
    (a, b) => composite(b.scores, DEFAULT_WEIGHTS) - composite(a.scores, DEFAULT_WEIGHTS)
  );
  out[`${days}`] = { meta, engineers: ranked.slice(0, TOP_N) };
  console.log(
    `${days}d: ${meta.totalMerged} merged (${meta.botPRs} bot), ${meta.humans} humans, ${meta.qualifying} qualifying. Top 5: ${ranked
      .slice(0, 5)
      .map((e) => e.login)
      .join(", ")}`
  );
}

mkdirSync("app/data", { recursive: true });
writeFileSync(
  "app/data/dashboard.json",
  JSON.stringify({
    repo: snapshot.repo,
    fetchedAt: snapshot.fetchedAt,
    windows: out,
  })
);
console.log("Wrote app/data/dashboard.json");
