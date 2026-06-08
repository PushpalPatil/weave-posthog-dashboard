/**
 * Fetches merged (and closed-unmerged) PRs from PostHog/posthog via GitHub GraphQL.
 *
 * Usage: bun scripts/fetch.ts --days 90
 * Output: data/raw-{days}d.json
 *
 * Strategy: GitHub search caps at 1000 results per query, so we slice the
 * window into date chunks and recursively split any chunk that exceeds the cap.
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";

const TOKEN = process.env.GITHUB_ACCESS_TOKEN;
if (!TOKEN) {
  console.error("GITHUB_ACCESS_TOKEN missing from env");
  process.exit(1);
}

const REPO = "PostHog/posthog";
const DAYS = Number(process.argv[process.argv.indexOf("--days") + 1] || 90);
const OUT = `data/raw-${DAYS}d.json`;
const CHECKPOINT = `data/.checkpoint-${DAYS}d.json`;

const since = new Date(Date.now() - DAYS * 24 * 3600 * 1000);

// ---------- GraphQL plumbing ----------

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 502 || res.status === 503 || res.status === 403 || res.status === 429) {
      const wait = Math.min(60, 2 ** attempt * 5);
      console.log(`  HTTP ${res.status}, retrying in ${wait}s...`);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    const json = (await res.json()) as { data?: T; errors?: { message: string; type?: string }[] };
    if (json.errors?.length) {
      const rateLimited = json.errors.some((e) => e.type === "RATE_LIMITED");
      if (rateLimited) {
        console.log("  GraphQL rate limited, sleeping 60s...");
        await new Promise((r) => setTimeout(r, 60_000));
        continue;
      }
      // Partial data with non-fatal errors (e.g. a deleted user) — accept if data exists.
      if (json.data) return json.data;
      throw new Error(json.errors.map((e) => e.message).join("; "));
    }
    if (!json.data) throw new Error("No data in response");
    return json.data;
  }
  throw new Error("Exhausted retries");
}

// ---------- Merged PRs (rich) ----------

const MERGED_QUERY = `
query ($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 25, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number
        title
        createdAt
        mergedAt
        additions
        deletions
        changedFiles
        bodyText
        author { login avatarUrl }
        labels(first: 10) { nodes { name } }
        files(first: 60) { totalCount nodes { path additions deletions } }
        reviews(first: 30) {
          totalCount
          nodes {
            author { login }
            state
            submittedAt
            bodyText
            comments { totalCount }
          }
        }
        closingIssuesReferences(first: 5) {
          totalCount
          nodes { number comments { totalCount } reactions { totalCount } }
        }
      }
    }
  }
}`;

const CLOSED_QUERY = `
query ($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 100, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { number author { login } closedAt }
    }
  }
}`;

interface RawPR {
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

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function countMerged(start: Date, end: Date): Promise<number> {
  const q = `repo:${REPO} is:pr is:merged merged:${fmt(start)}..${fmt(end)}`;
  const data = await gql<{ search: { issueCount: number } }>(
    `query ($q: String!) { search(query: $q, type: ISSUE, first: 1) { issueCount } }`,
    { q }
  );
  return data.search.issueCount;
}

/** Split [start, end] into chunks each under the 1000-result search cap. */
async function planChunks(start: Date, end: Date): Promise<[Date, Date][]> {
  const count = await countMerged(start, end);
  if (count < 950 || end.getTime() - start.getTime() < 24 * 3600 * 1000) {
    return [[start, end]];
  }
  const mid = new Date((start.getTime() + end.getTime()) / 2);
  const midNext = new Date(mid.getTime() + 24 * 3600 * 1000);
  return [...(await planChunks(start, mid)), ...(await planChunks(midNext, end))];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapPR(n: any): RawPR | null {
  if (!n || !n.number) return null;
  return {
    number: n.number,
    title: n.title,
    createdAt: n.createdAt,
    mergedAt: n.mergedAt,
    additions: n.additions,
    deletions: n.deletions,
    changedFiles: n.changedFiles,
    body: (n.bodyText || "").slice(0, 1500),
    author: n.author?.login || "(deleted)",
    avatarUrl: n.author?.avatarUrl || "",
    labels: (n.labels?.nodes || []).map((l: { name: string }) => l.name),
    files: (n.files?.nodes || []).map((f: { path: string; additions: number; deletions: number }) => ({
      path: f.path,
      additions: f.additions,
      deletions: f.deletions,
    })),
    filesTotal: n.files?.totalCount ?? 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviews: (n.reviews?.nodes || []).map((r: any) => ({
      author: r.author?.login || "(deleted)",
      state: r.state,
      submittedAt: r.submittedAt,
      bodyLen: (r.bodyText || "").length,
      comments: r.comments?.totalCount ?? 0,
    })),
    reviewsTotal: n.reviews?.totalCount ?? 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    closingIssues: (n.closingIssuesReferences?.nodes || []).filter(Boolean).map((i: any) => ({
      number: i.number,
      comments: i.comments?.totalCount ?? 0,
      reactions: i.reactions?.totalCount ?? 0,
    })),
  };
}

async function fetchChunk(start: Date, end: Date): Promise<RawPR[]> {
  const q = `repo:${REPO} is:pr is:merged merged:${fmt(start)}..${fmt(end)} sort:updated-asc`;
  const prs: RawPR[] = [];
  let cursor: string | null = null;
  for (;;) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await gql(MERGED_QUERY, { q, cursor });
    for (const n of data.search.nodes) {
      const pr = mapPR(n);
      if (pr) prs.push(pr);
    }
    if (!data.search.pageInfo.hasNextPage) break;
    cursor = data.search.pageInfo.endCursor;
  }
  return prs;
}

async function fetchClosedUnmerged(start: Date, end: Date) {
  const q = `repo:${REPO} is:pr is:closed is:unmerged closed:${fmt(start)}..${fmt(end)} sort:updated-asc`;
  const out: { number: number; author: string; closedAt: string }[] = [];
  let cursor: string | null = null;
  for (;;) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await gql(CLOSED_QUERY, { q, cursor });
    for (const n of data.search.nodes) {
      if (n?.number) out.push({ number: n.number, author: n.author?.login || "(deleted)", closedAt: n.closedAt });
    }
    if (!data.search.pageInfo.hasNextPage) break;
    cursor = data.search.pageInfo.endCursor;
  }
  return out;
}

// ---------- Main ----------

async function main() {
  mkdirSync("data", { recursive: true });
  const end = new Date();

  console.log(`Fetching ${REPO} PRs merged ${fmt(since)}..${fmt(end)} (${DAYS} days)`);

  // Resume from checkpoint if present
  let done: Record<string, RawPR[]> = {};
  if (existsSync(CHECKPOINT)) {
    done = JSON.parse(readFileSync(CHECKPOINT, "utf8"));
    console.log(`Resuming: ${Object.keys(done).length} chunks already fetched`);
  }

  const chunks = await planChunks(since, end);
  console.log(`Planned ${chunks.length} date chunks`);

  const merged: RawPR[] = [];
  for (const [s, e] of chunks) {
    const key = `${fmt(s)}..${fmt(e)}`;
    if (done[key]) {
      merged.push(...done[key]);
      continue;
    }
    process.stdout.write(`  chunk ${key} ... `);
    const prs = await fetchChunk(s, e);
    console.log(`${prs.length} PRs (total ${merged.length + prs.length})`);
    done[key] = prs;
    writeFileSync(CHECKPOINT, JSON.stringify(done));
    merged.push(...prs);
  }

  console.log(`Merged PRs: ${merged.length}. Fetching closed-unmerged (for merge rate)...`);
  // Closed-unmerged is lighter; chunk by 12 days to stay under the 1000-result search cap.
  const closed: { number: number; author: string; closedAt: string }[] = [];
  let cs = new Date(since);
  while (cs < end) {
    const ce = new Date(Math.min(cs.getTime() + 12 * 24 * 3600 * 1000, end.getTime()));
    const batch = await fetchClosedUnmerged(cs, ce);
    closed.push(...batch);
    console.log(`  closed ${fmt(cs)}..${fmt(ce)}: ${batch.length}`);
    cs = new Date(ce.getTime() + 24 * 3600 * 1000);
  }

  // Dedupe by PR number (chunk boundaries can overlap a day)
  const seen = new Set<number>();
  const mergedDeduped = merged.filter((p) => (seen.has(p.number) ? false : (seen.add(p.number), true)));
  const seenC = new Set<number>();
  const closedDeduped = closed.filter((p) => (seenC.has(p.number) ? false : (seenC.add(p.number), true)));

  const snapshot = {
    repo: REPO,
    windowDays: DAYS,
    fetchedAt: new Date().toISOString(),
    since: since.toISOString(),
    mergedCount: mergedDeduped.length,
    closedUnmergedCount: closedDeduped.length,
    merged: mergedDeduped,
    closedUnmerged: closedDeduped,
  };
  writeFileSync(OUT, JSON.stringify(snapshot));
  console.log(`Wrote ${OUT}: ${mergedDeduped.length} merged, ${closedDeduped.length} closed-unmerged`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
