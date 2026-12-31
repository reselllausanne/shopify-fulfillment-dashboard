#!/usr/bin/env npx tsx
/**
 * Shopify bulk feed worker: the Shopify counterpart of the Galaxus feed.
 *
 * The DB (SupplierVariant, written by the pckt worker) is the only truth. Every few minutes this
 * worker runs reprice-shopify-fast in drift mode: sizes changed since their last Shopify write are
 * priced with the usual formula and sent as Shopify bulk operations (price, express option added
 * or removed, Website stock 0/1), without reading products one by one. Once a night it runs the
 * full verify pass (one bulk export of the whole catalogue) that also repairs prices changed by
 * hand, learns new variant ids and inventory items, and records price locks.
 *
 * Env:
 *   SHOPIFY_BULK_FEED_INTERVAL_MIN        default 10   minutes between drift passes
 *   SHOPIFY_BULK_FEED_DRIFT_WINDOW_HOURS  default 2    how far back a drift pass looks at least (more after a long gap)
 *   SHOPIFY_BULK_FEED_LIMIT               default 150000 sizes per drift pass
 *   SHOPIFY_BULK_FEED_MAX_READS           default 300  product reads per pass (never-stamped sizes)
 *   SHOPIFY_BULK_FEED_VERIFY_HOUR_UTC     default 22   hour of the nightly verify pass (-1 = never)
 *   SHOPIFY_BULK_FEED_APPLY               default 1    0 = dry runs only
 *   SHOPIFY_BULK_FEED_INITIAL_DELAY_MS    default 60000
 *
 * A failed pass is never written down as done, and the phone rings when nothing has worked for two hours
 * (shopify/bulk/feedSchedule.ts).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { LINKS_VERSION, afterPass, nextPass, silentHours, type FeedState } from "@/shopify/bulk/feedSchedule";

const INTERVAL_MS = Math.max(2, Number(process.env.SHOPIFY_BULK_FEED_INTERVAL_MIN ?? 10)) * 60_000;
const DRIFT_WINDOW_HOURS = Math.max(1, Number(process.env.SHOPIFY_BULK_FEED_DRIFT_WINDOW_HOURS ?? 2));
const LIMIT = Math.max(1000, Number(process.env.SHOPIFY_BULK_FEED_LIMIT ?? 150_000));
const MAX_READS = Math.max(0, Number(process.env.SHOPIFY_BULK_FEED_MAX_READS ?? 300));
const VERIFY_HOUR_UTC = Number(process.env.SHOPIFY_BULK_FEED_VERIFY_HOUR_UTC ?? 22);
const APPLY = !["0", "false", "no"].includes(String(process.env.SHOPIFY_BULK_FEED_APPLY ?? "1").toLowerCase());
const INITIAL_DELAY_MS = Math.max(0, Number(process.env.SHOPIFY_BULK_FEED_INITIAL_DELAY_MS ?? 60_000));
const STATE_PATH = process.env.SHOPIFY_BULK_FEED_STATE_PATH ?? ".data/shopify-bulk-feed.json";
const HALT_PATH = process.env.SHOPIFY_BULK_FEED_HALT_PATH ?? ".data/shopify-bulk-feed.halt";

function readState(): FeedState {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as FeedState;
  } catch {
    return {};
  }
}

function writeState(state: FeedState): void {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error("[shopify-bulk-feed] state write failed:", err instanceof Error ? err.message : err);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs the reprice script as a child so a crash or OOM never takes the loop down. */
function runPass(args: string[], label: string): Promise<{ code: number | null; resume: string }> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["tsx", "scripts/reprice-shopify-fast.ts", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let resume = "";
    const onLine = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process.stdout.write(text.replace(/^/gm, `[${label}] `));
      const m = text.match(/RESUME shard[^\n]*/);
      if (m) resume = m[0];
    };
    child.stdout.on("data", onLine);
    child.stderr.on("data", (c: Buffer) => process.stderr.write(c.toString("utf8").replace(/^/gm, `[${label}] `)));
    child.on("close", (code) => resolve({ code, resume }));
  });
}

async function main() {
  console.log(
    `[shopify-bulk-feed] start | every ${INTERVAL_MS / 60_000} min | window ${DRIFT_WINDOW_HOURS}h | limit ${LIMIT} | reads ${MAX_READS} | verify ${VERIFY_HOUR_UTC}h UTC | apply=${APPLY}`
  );
  await sleep(INITIAL_DELAY_MS);
  for (;;) {
    if (fs.existsSync(HALT_PATH)) {
      console.log(`[shopify-bulk-feed] halted by ${HALT_PATH}`);
      await sleep(60_000);
      continue;
    }
    const state = readState();
    const t0 = Date.now();
    const pass = nextPass(state, t0, { verifyHourUtc: VERIFY_HOUR_UTC, minWindowHours: DRIFT_WINDOW_HOURS });
    const common = [...(APPLY ? ["--apply"] : []), "--bulk-push", "--progress-every=2000"];
    if (pass.kind === "verify") {
      console.log(`[shopify-bulk-feed] full check (${pass.night})`);
      writeState({ ...state, verifyStartedAt: new Date(t0).toISOString() });
    }
    const r =
      pass.kind === "verify"
        ? await runPass([...common, "--verify-bulk", "--limit=5000000", "--max-products=1000000", ...(state.links === LINKS_VERSION ? [] : ["--all-links"])], "verify")
        : await runPass(
            [
              ...common,
              "--only-drifted",
              `--drift-window-hours=${pass.windowHours}`,
              "--include-sold-out",
              "--no-read",
              `--max-reads=${MAX_READS}`,
              `--limit=${LIMIT}`,
              "--max-products=1000000",
              "--skip-fresh-hours=0",
            ],
            "drift"
          );
    const next = afterPass(state, pass, { ok: r.code === 0, result: r.resume || `exit ${r.code}`, startedAt: t0, endedAt: Date.now() });
    writeState(next);
    const silent = silentHours(next, Date.now());
    if (silent != null) {
      console.error(`[shopify-bulk-feed] no update of the shop for ${silent} h (${next.lastResult})`);
      await notifyNtfy({
        title: "Le site n'est plus mis à jour",
        message: `Aucun prix ni stock StockX envoyé au site depuis ${silent} h.\nLe programme réessaie tout seul ; si ce message revient, le dire à Claude.`,
        priority: "high",
        tags: ["warning"],
        dedupeKey: "shopify-bulk-feed-silent",
        dedupeTtlMs: 6 * 3_600_000,
      }).catch(() => undefined);
    }
    const elapsed = Date.now() - t0;
    const rest = Math.max(30_000, INTERVAL_MS - elapsed);
    console.log(`[shopify-bulk-feed] pass done in ${Math.round(elapsed / 1000)}s, next in ${Math.round(rest / 1000)}s`);
    await sleep(rest);
  }
}

main().catch((err) => {
  console.error("[shopify-bulk-feed] fatal:", err);
  process.exit(1);
});
