/**
 * LLM classification of top candidates' top PRs.
 *
 * Picks the top ~10 engineers by heuristic composite, takes each one's top 6
 * PRs by heuristic substance, and asks Claude to rate true significance (1-5)
 * and write a one-line "why this mattered" for a busy engineering leader.
 *
 * Usage: bun scripts/classify.ts
 * Reads:  data/raw-365d.json or data/raw-90d.json
 * Writes: data/classifications.json  (keyed by PR number; merged into scoring)
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  computeFactors,
  composite,
  DEFAULT_WEIGHTS,
  prSubstance,
  type RawSnapshot,
  type RawPR,
  type Classification,
} from "../lib/scoring";

const API_KEY = process.env.ANTHROPIC_API_KEY;
if (!API_KEY) {
  console.error("ANTHROPIC_API_KEY missing from env");
  process.exit(1);
}

const TOP_ENGINEERS = 10;
const PRS_PER_ENGINEER = 6;
const MODEL = "claude-sonnet-4-6";

const rawPath = existsSync("data/raw-365d.json") ? "data/raw-365d.json" : "data/raw-90d.json";
const snapshot: RawSnapshot = JSON.parse(readFileSync(rawPath, "utf8"));
const prByNumber = new Map(snapshot.merged.map((p) => [p.number, p]));

// Rank on the 90d window (the required one) to pick candidates. Existing
// classifications are applied first so each engineer's topPRs reflect final
// scoring — a second run grades any PRs that reshuffled into the top.
const existing: Record<string, Classification> = existsSync("data/classifications.json")
  ? JSON.parse(readFileSync("data/classifications.json", "utf8"))
  : {};
const { engineers } = computeFactors(snapshot, 90, existing);
const top = [...engineers]
  .sort((a, b) => composite(b.scores, DEFAULT_WEIGHTS) - composite(a.scores, DEFAULT_WEIGHTS))
  .slice(0, TOP_ENGINEERS);

const targets: RawPR[] = [];
for (const eng of top) {
  for (const tp of eng.topPRs.slice(0, PRS_PER_ENGINEER)) {
    const pr = prByNumber.get(tp.number);
    if (pr) targets.push(pr);
  }
}
console.log(`Classifying ${targets.length} PRs from ${top.length} engineers: ${top.map((e) => e.login).join(", ")}`);

async function classify(pr: RawPR): Promise<Classification | null> {
  const files = pr.files
    .slice(0, 30)
    .map((f) => `${f.path} (+${f.additions}/-${f.deletions})`)
    .join("\n");
  const prompt = `You are evaluating one merged pull request from the PostHog repository (open-source product analytics platform) to assess its engineering significance for an impact analysis read by an engineering leader.

PR #${pr.number}: ${pr.title}
Total: +${pr.additions}/-${pr.deletions} across ${pr.changedFiles} files
Labels: ${pr.labels.join(", ") || "(none)"}
Closes ${pr.closingIssues.length} linked issue(s)

Description (truncated):
${pr.body || "(empty)"}

Files (first 30):
${files}

Respond with ONLY a JSON object, no markdown fences:
{
  "category": one of "feature" | "fix" | "refactor" | "performance" | "infra" | "migration" | "chore",
  "significance": 1-5 where 1 = trivial/routine churn, 2 = minor, 3 = solid useful change, 4 = substantial feature or risky migration done well, 5 = major capability or architecture-level change,
  "summary": one sentence (max 22 words) telling a busy engineering leader what shipped and why it mattered. No PR numbers, no fluff.
}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": API_KEY!,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 300,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
        continue;
      }
      const json = (await res.json()) as { content?: { type: string; text?: string }[]; error?: { message: string } };
      if (json.error) throw new Error(json.error.message);
      const text = json.content?.find((c) => c.type === "text")?.text ?? "";
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) throw new Error("no JSON in response");
      const parsed = JSON.parse(match[0]);
      return {
        category: String(parsed.category || "feature"),
        significance: Math.max(1, Math.min(5, Number(parsed.significance) || 3)),
        summary: String(parsed.summary || "").slice(0, 200),
      };
    } catch (e) {
      if (attempt === 2) {
        console.error(`  PR #${pr.number} failed: ${e}`);
        return null;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return null;
}

// Concurrency-limited pool
const results: Record<string, Classification> = existsSync("data/classifications.json")
  ? JSON.parse(readFileSync("data/classifications.json", "utf8"))
  : {};

const queue = targets.filter((p) => !results[String(p.number)]);
console.log(`${queue.length} to classify (${targets.length - queue.length} cached)`);

const CONCURRENCY = 6;
let i = 0;
let done = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (i < queue.length) {
      const pr = queue[i++];
      const cls = await classify(pr);
      if (cls) {
        results[String(pr.number)] = cls;
        done++;
        if (done % 10 === 0) {
          writeFileSync("data/classifications.json", JSON.stringify(results, null, 2));
          console.log(`  ${done}/${queue.length}`);
        }
      }
    }
  })
);

writeFileSync("data/classifications.json", JSON.stringify(results, null, 2));
console.log(`Done. ${Object.keys(results).length} classifications in data/classifications.json`);

// Sanity print: significance distribution
const dist = new Map<number, number>();
for (const c of Object.values(results)) dist.set(c.significance, (dist.get(c.significance) || 0) + 1);
console.log("Significance distribution:", Object.fromEntries([...dist.entries()].sort()));
// Suppress unused import warning
void prSubstance;
