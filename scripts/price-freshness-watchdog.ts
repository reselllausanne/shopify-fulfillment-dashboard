/**
 * Price freshness watchdog (run every 15 min by scripts/price-freshness-watchdog-cron.sh).
 *
 * The StockX live stream stopped on 2026-11-28 and nobody noticed for 8 days while
 * sales went out at stale prices. This checks every link of the price chain and mails
 * STOCKX_ALERT_EMAIL when one stalls. Same problems are mailed at most every 6h.
 *
 *   npx tsx scripts/price-freshness-watchdog.ts [--sse-age-min=N] [--send]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { prisma } from "@/app/lib/prisma";
import { getMailer } from "@/app/lib/mailer";

const STATE_PATH = process.env.PRICE_WATCHDOG_STATE_PATH ?? ".data/price-watchdog.json";
const REMIND_MS = 6 * 3_600_000;

function arg(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
}

type Problem = { key: string; text: string };

async function check(): Promise<{ problems: Problem[]; facts: Record<string, unknown> }> {
  const problems: Problem[] = [];
  const facts: Record<string, unknown> = {};

  const pcktMode = (process.env.STX_DATA_SOURCE ?? "").trim().toLowerCase() === "pckt";
  if (pcktMode) {
    let cp: { lastOkAt?: string | null; creditsRemaining?: number | null; lastError?: string | null } | null = null;
    try {
      cp = JSON.parse(readFileSync(process.env.PCKT_CHECKPOINT_PATH ?? ".data/pckt-changes.json", "utf8"));
    } catch {
      cp = null;
    }
    const okAge = cp?.lastOkAt ? (Date.now() - new Date(cp.lastOkAt).getTime()) / 60_000 : Infinity;
    facts.pckt = { lastOkAgeMin: Number.isFinite(okAge) ? Math.round(okAge) : null, credits: cp?.creditsRemaining ?? null, lastError: cp?.lastError ?? null };
    if (okAge > 20) {
      problems.push({
        key: "pckt-worker",
        text: `Le worker pckt (flux de prix StockX) n'a pas réussi de passage depuis ${Number.isFinite(okAge) ? Math.round(okAge) + " min" : "son démarrage"}${cp?.lastError ? ` (dernière erreur : ${cp.lastError.slice(0, 160)})` : ""}.`,
      });
    }
    const minCredits = Number(process.env.PCKT_CREDITS_ALERT_BELOW ?? 20_000);
    if (cp?.creditsRemaining != null && cp.creditsRemaining < minCredits) {
      problems.push({ key: "pckt-credits", text: `Crédits pckt.sh restants : ${Math.round(cp.creditsRemaining)} (seuil ${minCredits}). Recharger avant l'arrêt des mises à jour.` });
    }
  }

  const sseAge = Number(arg("sse-age-min"));
  if (!pcktMode && Number.isFinite(sseAge)) {
    facts.sseAgeMin = sseAge;
    if (sseAge > 15) {
      problems.push({
        key: "sse",
        text: `Flux StockX en direct muet depuis ${Math.round(sseAge)} min (dernier événement reçu). Vérifier sse-listener-db et l'accès KickDB.`,
      });
    }
  }

  const [kick] = await prisma.$queryRawUnsafe<Array<{ n: number; stale: number }>>(`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE p."lastFetchedAt" IS NULL
                             OR p."lastFetchedAt" < now() - interval '26 hours')::int AS stale
    FROM "ShopifySyncState" s
    JOIN "KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
    WHERE s."syncStatus" = 'synced' AND COALESCE(p."notFound", false) = false`);
  facts.kickdb = kick;
  if (kick && kick.n > 0 && kick.stale / kick.n > 0.05) {
    problems.push({
      key: "kickdb",
      text: `${kick.stale} produits Shopify sur ${kick.n} (${Math.round((kick.stale / kick.n) * 100)} %) n'ont pas été relus chez KickDB depuis plus de 26 h. Le passage quotidien (worker-shopify-stx-price-sync) prend du retard.`,
    });
  }

  const backlog = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '90s'`);
    return tx.$queryRawUnsafe<Array<{ n: number }>>(`
      SELECT count(*)::int AS n
      FROM "SupplierVariant" sv
      JOIN "ChannelListingState" cls
        ON cls.channel = 'SHOPIFY' AND cls."supplierVariantId" = sv."supplierVariantId"
      WHERE sv."updatedAt" > now() - interval '6 hours'
        AND sv."updatedAt" < now() - interval '45 minutes'
        AND sv."supplierVariantId" LIKE 'stx_%'
        AND sv.stock > 0
        AND cls."lastSyncedAt" < sv."updatedAt"`);
  }, { timeout: 120_000 });
  facts.publishBacklog = backlog[0]?.n ?? 0;
  if ((backlog[0]?.n ?? 0) > 2000) {
    problems.push({
      key: "publish",
      text: `${backlog[0]!.n} tailles changées en base depuis plus de 45 min ne sont pas encore passées sur Shopify. Vérifier shopify-price-publish-cron.sh (/var/log/resell/shopify-price-publish.log).`,
    });
  }

  const lastFeed = await (prisma as any).galaxusFeedRun.findFirst({
    where: { success: true, scope: { in: ["stock-price", "stock", "full"] } },
    orderBy: { finishedAt: "desc" },
    select: { finishedAt: true },
  });
  const feedAgeMin = lastFeed?.finishedAt
    ? (Date.now() - new Date(lastFeed.finishedAt).getTime()) / 60_000
    : Infinity;
  facts.galaxusFeedAgeMin = Math.round(feedAgeMin);
  if (feedAgeMin > 180) {
    problems.push({
      key: "galaxus",
      text: `Dernier envoi stock/prix Galaxus réussi il y a ${Number.isFinite(feedAgeMin) ? Math.round(feedAgeMin) + " min" : "jamais"}.`,
    });
  }

  return { problems, facts };
}

type State = { keys: string; sentAt: number };

function loadState(): State | null {
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  } catch {
    return null;
  }
}

async function main() {
  const { problems, facts } = await check();
  console.log(JSON.stringify({ at: new Date().toISOString(), problems: problems.map((p) => p.key), facts }));
  if (!process.argv.includes("--send")) return;

  const keys = problems.map((p) => p.key).sort().join(",");
  const state = loadState();
  const changed = !state || state.keys !== keys;
  const due = !state || Date.now() - state.sentAt > REMIND_MS;
  if (!keys) {
    if (state?.keys) writeState({ keys: "", sentAt: Date.now() });
    return;
  }
  if (!changed && !due) return;

  const to = (process.env.STOCKX_ALERT_EMAIL || process.env.POSTMARK_FROM_EMAIL || "").trim();
  if (!to) {
    console.warn("[PRICE_WATCHDOG] no STOCKX_ALERT_EMAIL; alert not mailed");
    return;
  }
  const text = [
    "Alerte fraîcheur des prix :",
    "",
    ...problems.map((p) => `- ${p.text}`),
    "",
    `Détails : ${JSON.stringify(facts)}`,
  ].join("\n");
  const res = await getMailer().sendRawEmail({
    to,
    subject: `[ALERTE PRIX] ${problems.length} problème(s) : ${keys}`,
    textBody: text,
    htmlBody: `<pre style="font-family:sans-serif;white-space:pre-wrap">${text.replace(/</g, "&lt;")}</pre>`,
    ignoreOverride: true,
  });
  if (res.ok) writeState({ keys, sentAt: Date.now() });
  else console.warn("[PRICE_WATCHDOG] email failed:", res.error);
}

function writeState(s: State) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s));
}

main()
  .catch((err) => {
    console.error("[PRICE_WATCHDOG] failed", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
