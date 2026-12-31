/**
 * Bulk run of the product page generator through the Message Batches API (half price).
 * Builds facts, sends the requests, waits, checks every page, sends failed pages once
 * more with the checker's remarks, and saves the result. Writes nothing to Shopify:
 * `content-write.ts` does that from `results.jsonl`.
 *
 *   npx tsx scripts/content-batch.ts --in products.json --out run-dir --max-usd 25 [--limit 500] [--facts shopify]
 *
 * `--facts shopify` builds facts from the Shopify product only (no pckt credit); default `pckt`.
 *
 * Everything is kept in --out, so a stopped run continues where it was and a page is
 * never paid twice. `--max-usd` is the ceiling for the whole folder, past runs included.
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { buildFacts, factsFromShopify, hasEnoughFacts, type ProductFacts, type ShopifyProductInput } from "@/shopify/content/facts";
import { buildRequest, ContentSchema, CONTENT_MODEL, CONTENT_PROMPT_VERSION, type GeneratedContent, type GenerationUsage } from "@/shopify/content/generate";
import { validateContent } from "@/shopify/content/validate";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v && !v.startsWith("--")) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
}

/** USD per million tokens through batches (half the list price). */
const BATCH_PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 2, output: 10 },
  "claude-sonnet-5-5": { input: 1, output: 5 },
  "claude-haiku-5-5": { input: 0.05, output: 0.25 },
};
/** Planned cost of one request before its real usage is known. */
const ESTIMATE_USD = Number(process.env.PRODUCT_CONTENT_ESTIMATE_USD ?? 0.035);
const BATCH_SIZE = Number(process.env.PRODUCT_CONTENT_BATCH_SIZE ?? 4000);
const FACTS_MODE = arg("facts", "pckt");
const MAX_SENDS = 3;
const POLL_MS = 60_000;

type Entry = {
  handle: string;
  stage: "todo" | "sent" | "done";
  sends: number;
  withImage: boolean;
  feedback?: string[];
  batchId?: string;
};
type State = { model: string; products: Record<string, Entry>; batches: Array<{ id: string; sentAt: string; count: number; collected: boolean }>; usage: GenerationUsage };
type Row = {
  handle: string;
  title: string;
  facts: ProductFacts;
  status: "ok" | "failed_checks" | "skipped" | "error";
  attempts: number;
  problems: string[];
  content: GeneratedContent | null;
};

const numericId = (gid: string) => gid.split("/").pop()!;

function costUsd(u: GenerationUsage): number {
  const p = BATCH_PRICES[CONTENT_MODEL];
  if (!p) throw new Error(`no batch price known for ${CONTENT_MODEL}`);
  return ((u.inputTokens + u.cacheWriteTokens * 1.25 + u.cacheReadTokens * 0.1) * p.input + u.outputTokens * p.output) / 1e6;
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) await work(items[next++]!);
    })
  );
}

async function main() {
  const outDir = arg("out");
  const maxUsd = Number(arg("max-usd"));
  const input = (JSON.parse(fs.readFileSync(arg("in"), "utf8")) as ShopifyProductInput[]).slice(0, Number(arg("limit", "1000000")));
  const factsDir = path.join(outDir, "facts");
  fs.mkdirSync(factsDir, { recursive: true });
  const stateFile = path.join(outDir, "state.json");
  const resultsFile = path.join(outDir, "results.jsonl");
  const state: State = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
    : { model: CONTENT_MODEL, products: {}, batches: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  if (state.model !== CONTENT_MODEL) throw new Error(`this folder was started with ${state.model}; use another --out for ${CONTENT_MODEL}`);
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
  const client = new Anthropic();

  const factsOf = (handle: string): ProductFacts => JSON.parse(fs.readFileSync(path.join(factsDir, `${handle}.json`), "utf8"));
  const finish = (id: string, row: Row) => {
    fs.appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
    state.products[id]!.stage = "done";
  };

  // 1. Facts for every product not seen yet.
  const fresh = input.filter((p) => !state.products[numericId(p.id)]);
  let built = 0;
  await pool(fresh, Number(arg("concurrency", "6")), async (p) => {
    const id = numericId(p.id);
    const file = path.join(factsDir, `${p.handle}.json`);
    try {
      const facts: ProductFacts = fs.existsSync(file)
        ? JSON.parse(fs.readFileSync(file, "utf8"))
        : FACTS_MODE === "shopify"
          ? factsFromShopify(p)
          : await buildFacts(p);
      if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(facts));
      state.products[id] = { handle: p.handle, stage: "todo", sends: 0, withImage: Boolean(facts.heroImageUrl) };
      if (!hasEnoughFacts(facts)) {
        finish(id, { handle: p.handle, title: p.title, facts, status: "skipped", attempts: 0, problems: ["not enough facts: no source text and no photo"], content: null });
      }
    } catch (e) {
      console.error(`facts ${p.handle}: ${String(e).slice(0, 160)}`);
    }
    if (++built % 200 === 0) {
      save();
      console.log(`facts ${built}/${fresh.length}`);
    }
  });
  save();

  const collect = async (batchId: string) => {
    for await (const entry of await client.messages.batches.results(batchId)) {
      const id = entry.custom_id.split("-")[0]!.slice(1);
      const product = state.products[id];
      if (!product || product.stage !== "sent" || product.batchId !== batchId) continue;
      const facts = factsOf(product.handle);
      const row = (status: Row["status"], problems: string[], content: GeneratedContent | null): Row => ({ handle: product.handle, title: facts.title, facts, status, attempts: product.sends, problems, content });
      const again = (change: Partial<Entry>, last: Row) => {
        if (product.sends >= MAX_SENDS) return finish(id, last);
        Object.assign(product, change, { stage: "todo" });
      };
      const result = entry.result;
      if (result.type === "errored") {
        const why = JSON.stringify(result.error).slice(0, 300);
        // Out of credit: not the page's fault. Back in the queue without counting the send.
        if (/credit balance|billing/i.test(why)) {
          product.sends = Math.max(0, product.sends - 1);
          product.stage = "todo";
          continue;
        }
        // Most often a picture the API could not fetch: write from the facts alone.
        if (product.withImage) again({ withImage: false }, row("error", [why], null));
        else finish(id, row("error", [why], null));
        continue;
      }
      if (result.type !== "succeeded") {
        again({}, row("error", [result.type], null));
        continue;
      }
      const message = result.message;
      const u = message.usage;
      state.usage.inputTokens += u.input_tokens ?? 0;
      state.usage.outputTokens += u.output_tokens ?? 0;
      state.usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      state.usage.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      if (message.stop_reason === "refusal" || message.stop_reason === "max_tokens") {
        finish(id, row("error", [message.stop_reason], null));
        continue;
      }
      const text = message.content.find((b) => b.type === "text");
      let content: GeneratedContent | null = null;
      try {
        content = ContentSchema.parse(JSON.parse(text && text.type === "text" ? text.text : ""));
      } catch {
        again({}, row("error", ["unparsed"], null));
        continue;
      }
      const problems = validateContent(facts, content);
      if (problems.length === 0) finish(id, row("ok", [], content));
      else if (product.feedback) finish(id, row("failed_checks", problems, content));
      else again({ feedback: problems }, row("failed_checks", problems, content));
    }
  };

  // 2. Collect, send, wait, until nothing is left or the ceiling is reached.
  for (;;) {
    let waiting = 0;
    for (const batch of state.batches.filter((b) => !b.collected)) {
      const status = await client.messages.batches.retrieve(batch.id);
      if (status.processing_status !== "ended") {
        waiting += status.request_counts.processing;
        continue;
      }
      await collect(batch.id);
      // Anything the results did not mention goes back in the queue.
      for (const p of Object.values(state.products)) if (p.stage === "sent" && p.batchId === batch.id) p.stage = "todo";
      batch.collected = true;
      save();
      console.log(`batch ${batch.id} collected; spent so far ${costUsd(state.usage).toFixed(2)} USD`);
    }
    const inFlight = Object.values(state.products).filter((p) => p.stage === "sent").length;
    const todo = Object.entries(state.products).filter(([, p]) => p.stage === "todo");
    if (!todo.length && !inFlight) break;
    if (todo.length) {
      const room = Math.floor((maxUsd - costUsd(state.usage) - inFlight * ESTIMATE_USD) / ESTIMATE_USD);
      if (room <= 0 && !inFlight) {
        console.log(`ceiling of ${maxUsd} USD reached with ${todo.length} pages left; nothing more is sent`);
        break;
      }
      const chunk = todo.slice(0, Math.min(BATCH_SIZE, Math.max(0, room)));
      if (chunk.length) {
        const requests = chunk.map(([id, p]) => {
          const { model, max_tokens, system, output_config, messages } = buildRequest(factsOf(p.handle), { withImage: p.withImage, feedback: p.feedback });
          return { custom_id: `p${id}-s${p.sends + 1}`, params: { model, max_tokens, system, output_config, messages } };
        });
        let batch;
        try {
          batch = await client.messages.batches.create({ requests });
        } catch (e) {
          // Too many requests queued for the account: wait for running batches to finish.
          if (e instanceof Anthropic.BadRequestError && /credit balance/i.test(String(e.message))) {
            console.log(`no Anthropic credit left: ${todo.length} pages not sent; add credit, then run the same command again`);
            break;
          }
          if (!(e instanceof Anthropic.RateLimitError) || !inFlight) throw e;
          console.log(`batch queue full (${inFlight} pages in flight); waiting`);
          await new Promise((r) => setTimeout(r, POLL_MS * 5));
          continue;
        }
        for (const [, p] of chunk) Object.assign(p, { stage: "sent", sends: p.sends + 1, batchId: batch.id });
        state.batches.push({ id: batch.id, sentAt: new Date().toISOString(), count: chunk.length, collected: false });
        save();
        console.log(`batch ${batch.id} sent: ${chunk.length} pages`);
        continue;
      }
    }
    if (waiting || inFlight) await new Promise((r) => setTimeout(r, POLL_MS));
  }
  save();

  const rows = fs.existsSync(resultsFile) ? fs.readFileSync(resultsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : [];
  const count = (s: Row["status"]) => rows.filter((r) => r.status === s).length;
  console.log(
    JSON.stringify({ model: CONTENT_MODEL, prompt: CONTENT_PROMPT_VERSION, products: rows.length, ok: count("ok"), failedChecks: count("failed_checks"), skipped: count("skipped"), errors: count("error"), spentUsd: Number(costUsd(state.usage).toFixed(2)), usage: state.usage })
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
