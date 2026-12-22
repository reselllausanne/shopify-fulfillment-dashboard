/**
 * Writes generated pages to Shopify, or puts the previous texts back.
 *
 *   npx tsx scripts/content-write.ts --results out/results.json --backup ~/Projects/content-backups [--limit 20] [--handle x] [--force]
 *   npx tsx scripts/content-write.ts --restore --backup ~/Projects/content-backups --handle x
 *
 * Only pages that pass today's checks are written. Progress is kept next to the results
 * file (`written.json`), so a stopped run picks up where it was.
 */
import fs from "node:fs";
import path from "node:path";
import { hasEnoughFacts, type ProductFacts } from "@/shopify/content/facts";
import type { GeneratedContent } from "@/shopify/content/generate";
import { readBackup, restorePage, writePage, type PageBackup, type WriteResult } from "@/shopify/content/shopifyWriter";
import { validateContent } from "@/shopify/content/validate";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v && !v.startsWith("--")) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
}
const flag = (name: string) => process.argv.includes(`--${name}`);

type Row = { handle: string; status: string; facts: ProductFacts; content: GeneratedContent | null };

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) await work(items[next++]!);
    })
  );
}

async function restore(backupDir: string): Promise<void> {
  const handle = arg("handle", "");
  const files = fs.readdirSync(backupDir).filter((f) => f.endsWith(".json"));
  const backups = files
    .map((f) => JSON.parse(fs.readFileSync(path.join(backupDir, f), "utf8")) as PageBackup)
    .filter((b) => (handle ? b.product.handle === handle : flag("all")));
  if (!backups.length) throw new Error("nothing to restore: give --handle <handle> or --all");
  for (const b of backups) {
    const res = await restorePage(b);
    console.log(`${res.status} ${b.product.handle}${res.detail ? ` — ${res.detail}` : ""}`);
  }
}

async function main() {
  const backupDir = arg("backup");
  if (flag("restore")) return restore(backupDir);

  const resultsFile = arg("results");
  const raw = fs.readFileSync(resultsFile, "utf8");
  // A batch run may be appending to the file: an unfinished last line is ignored.
  const parseLine = (l: string) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  };
  const rows = (resultsFile.endsWith(".jsonl") ? raw.split("\n").filter(Boolean).map(parseLine).filter(Boolean) : JSON.parse(raw)) as Row[];
  const progressFile = path.join(path.dirname(resultsFile), "written.json");
  const progress: Record<string, WriteResult & { at: string }> = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile, "utf8")) : {};
  const handle = arg("handle", "");
  const force = flag("force");
  const ready = rows.filter(
    (r) => r.status === "ok" && r.content && hasEnoughFacts(r.facts) && validateContent(r.facts, r.content).length === 0 && (!handle || r.handle === handle)
  );
  const todo = ready.filter((r) => force || !["written", "unchanged"].includes(progress[r.handle]?.status ?? "")).slice(0, Number(arg("limit", "1000000")));
  console.log(`${ready.length} pages pass the checks, ${todo.length} to write`);

  const counts: Record<string, number> = {};
  let done = 0;
  await pool(todo, Number(arg("concurrency", "3")), async (r) => {
    let res: WriteResult;
    try {
      res = await writePage(r.facts, r.content!, { backupDir, force });
    } catch (e) {
      res = { status: "failed", detail: String(e).slice(0, 300) };
    }
    progress[r.handle] = { ...res, at: new Date().toISOString() };
    counts[res.status] = (counts[res.status] ?? 0) + 1;
    if (res.status !== "written") console.log(`${res.status} ${r.handle}${res.detail ? ` — ${res.detail}` : ""}`);
    if (++done % 20 === 0) {
      fs.writeFileSync(progressFile, JSON.stringify(progress));
      console.log(`${done}/${todo.length}`);
    }
    if (!readBackup(backupDir, r.facts.shopifyId) && res.status === "written") console.log(`warning: no backup file for ${r.handle}`);
  });
  fs.writeFileSync(progressFile, JSON.stringify(progress));
  console.log(JSON.stringify(counts));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
