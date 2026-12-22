/**
 * Product content dry run: builds facts, writes FR/DE/EN pages with Claude, runs the
 * checks and saves a report. Reads a JSON file of Shopify products; writes nothing to Shopify.
 *
 *   npx tsx scripts/content-sample.ts --in sample.json --out out-dir [--limit 100] [--concurrency 4]
 */
import fs from "node:fs";
import path from "node:path";
import { buildFacts, hasEnoughFacts, type ProductFacts, type ShopifyProductInput } from "@/shopify/content/facts";
import { CONTENT_MODEL, CONTENT_PROMPT_VERSION, generateContent, type GeneratedContent, type GenerationUsage } from "@/shopify/content/generate";
import { LANGS, renderPage, type RenderedPage } from "@/shopify/content/render";
import { validateContent } from "@/shopify/content/validate";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
}

type Row = {
  handle: string;
  title: string;
  facts: ProductFacts;
  status: "ok" | "failed_checks" | "skipped" | "error";
  attempts: number;
  problems: string[];
  content: GeneratedContent | null;
  pages: Record<string, RenderedPage> | null;
  usage: GenerationUsage;
  before: { description: string; seoTitle: string; seoDescription: string; hasDe: boolean; hasEn: boolean };
};

const addUsage = (a: GenerationUsage, b: GenerationUsage): GenerationUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});
/** `--revalidate`: run the current checks again on saved pages and drop the ones that now fail. */
const REVALIDATE = process.argv.includes("--revalidate");
const ZERO: GenerationUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

async function one(p: any, factsDir: string): Promise<Row> {
  const factsFile = path.join(factsDir, `${p.handle}.json`);
  let facts: ProductFacts;
  if (fs.existsSync(factsFile)) facts = JSON.parse(fs.readFileSync(factsFile, "utf8"));
  else {
    facts = await buildFacts(p as ShopifyProductInput);
    fs.writeFileSync(factsFile, JSON.stringify(facts, null, 1));
  }
  const before = {
    description: String(p.descriptionHtml ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    seoTitle: p.seo?.title ?? "",
    seoDescription: p.seo?.description ?? "",
    hasDe: (p.trDe ?? []).some((t: any) => t.key === "body_html"),
    hasEn: (p.trEn ?? []).some((t: any) => t.key === "body_html"),
  };
  const row: Row = { handle: p.handle, title: p.title, facts, status: "error", attempts: 0, problems: [], content: null, pages: null, usage: ZERO, before };
  if (!hasEnoughFacts(facts)) {
    row.status = "skipped";
    row.problems = ["not enough facts: no source text and no photo"];
    return row;
  }
  let feedback: string[] | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    row.attempts = attempt;
    const res = await generateContent(facts, feedback);
    row.usage = addUsage(row.usage, res.usage);
    if (!res.ok) {
      row.problems = [res.reason];
      return row;
    }
    row.content = res.content;
    row.problems = validateContent(facts, res.content);
    if (row.problems.length === 0) {
      row.status = "ok";
      row.pages = Object.fromEntries(LANGS.map((l) => [l, renderPage(facts, res.content, l)]));
      return row;
    }
    feedback = row.problems;
  }
  row.status = "failed_checks";
  row.pages = row.content ? Object.fromEntries(LANGS.map((l) => [l, renderPage(facts, row.content!, l)])) : null;
  return row;
}

async function main() {
  const input = JSON.parse(fs.readFileSync(arg("in"), "utf8")) as any[];
  const outDir = arg("out");
  const limit = Number(arg("limit", String(input.length)));
  const concurrency = Number(arg("concurrency", "4"));
  const factsDir = path.join(outDir, "facts");
  fs.mkdirSync(factsDir, { recursive: true });
  const resultsFile = path.join(outDir, "results.json");
  const done: Row[] = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, "utf8")) : [];
  const keep = (r: Row) =>
    r.status !== "error" && (!REVALIDATE || (r.status === "ok" && r.content && hasEnoughFacts(r.facts) && validateContent(r.facts, r.content).length === 0));
  const have = new Set(done.filter(keep).map((r) => r.handle));
  const rows = done.filter((r) => have.has(r.handle));
  const todo = input.slice(0, limit).filter((p) => !have.has(p.handle));
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < todo.length) {
        const p = todo[next++];
        try {
          rows.push(await one(p, factsDir));
        } catch (e) {
          console.error(`error ${p.handle}: ${String(e).slice(0, 200)}`);
        }
        if (rows.length % 5 === 0) fs.writeFileSync(resultsFile, JSON.stringify(rows));
      }
    })
  );
  fs.writeFileSync(resultsFile, JSON.stringify(rows));
  const total = rows.reduce((a, r) => addUsage(a, r.usage), ZERO);
  const count = (s: Row["status"]) => rows.filter((r) => r.status === s).length;
  console.log(
    JSON.stringify(
      { model: CONTENT_MODEL, prompt: CONTENT_PROMPT_VERSION, products: rows.length, ok: count("ok"), failedChecks: count("failed_checks"), skipped: count("skipped"), errors: count("error"), secondAttempts: rows.filter((r) => r.attempts > 1).length, usage: total },
      null,
      1
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
