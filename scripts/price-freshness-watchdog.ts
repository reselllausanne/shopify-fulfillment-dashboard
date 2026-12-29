/**
 * Off since 2026-12-07 (server cron removed). lib/priceGuard/watch.ts does the job now, inside the ops background
 * worker. Kept for a manual look at every link of the chain (without --send).
 *
 * Price freshness watchdog (run every 15 min by scripts/price-freshness-watchdog-cron.sh).
 *
 * The StockX live stream stopped on 2026-11-28 and nobody noticed for 8 days while
 * sales went out at stale prices. This checks every link of the price chain and mails
 * STOCKX_ALERT_EMAIL when one stalls. Same problems are mailed at most every 6h.
 *
 * Every check is isolated: when one cannot run (2026-12-06 → 07 the backlog count hit the
 * statement timeout on every run and no alert at all went out for 20 h) it becomes its own
 * problem and the others still report. A fatal error pushes ntfy once per 6 h.
 *
 *   npx tsx scripts/price-freshness-watchdog.ts [--sse-age-min=N] [--send]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { prisma } from "@/app/lib/prisma";
import { getMailer } from "@/app/lib/mailer";
import { notifyNtfy } from "@/lib/notify/ntfy";

const STATE_PATH = process.env.PRICE_WATCHDOG_STATE_PATH ?? ".data/price-watchdog.json";
const REMIND_MS = 6 * 3_600_000;
const GOAT_CHECKPOINT = process.env.GOAT_CHECKPOINT_PATH ?? ".data/goat-prices.json";
/** The backlog alert fires above 2000; counting further is wasted IO on a loaded DB. */
const BACKLOG_COUNT_CAP = 5_000;

function arg(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
}

type Problem = { key: string; text: string };

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function ageMin(iso: string | null | undefined): number {
  if (!iso) return Infinity;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? (Date.now() - t) / 60_000 : Infinity;
}

function fmtMin(m: number): string {
  return Number.isFinite(m) ? `${Math.round(m)} min` : "jamais";
}

async function check(): Promise<{ problems: Problem[]; facts: Record<string, unknown> }> {
  const problems: Problem[] = [];
  const facts: Record<string, unknown> = {};

  /** Run one check; a failure becomes a problem of its own instead of killing the run. */
  const guarded = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
      facts[`${name}Error`] = msg.slice(0, 300);
      problems.push({
        key: `watchdog-${name}`,
        text: `Contrôle « ${name} » impossible : ${msg.slice(0, 160)}. Les autres contrôles ont tourné ; si c'est un statement timeout, la base est saturée.`,
      });
    }
  };

  const pcktMode = (process.env.STX_DATA_SOURCE ?? "").trim().toLowerCase() === "pckt";
  if (pcktMode) {
    const cp = readJsonFile<{ lastOkAt?: string | null; lastTickAt?: string | null; creditsRemaining?: number | null; lastError?: string | null }>(
      process.env.PCKT_CHECKPOINT_PATH ?? ".data/pckt-changes.json"
    );
    const hbPath = process.env.PCKT_HEARTBEAT_PATH ?? ".data/pckt-heartbeat.json";
    const hb = readJsonFile<{ at?: string; phase?: string; tickStartedAt?: string | null; progress?: number }>(hbPath);
    let hbAge = ageMin(hb?.at);
    if (!Number.isFinite(hbAge)) {
      try {
        hbAge = (Date.now() - statSync(hbPath).mtimeMs) / 60_000;
      } catch {
        /* no heartbeat file: worker predates it or is down */
      }
    }
    const okAge = ageMin(cp?.lastOkAt);
    facts.pckt = {
      lastOkAgeMin: Number.isFinite(okAge) ? Math.round(okAge) : null,
      heartbeatAgeMin: Number.isFinite(hbAge) ? Math.round(hbAge) : null,
      phase: hb?.phase ?? null,
      tickProgress: hb?.progress ?? null,
      credits: cp?.creditsRemaining ?? null,
      lastError: cp?.lastError ?? null,
    };
    if (okAge > 20) {
      const alive = hbAge < 15;
      const tickAge = ageMin(hb?.tickStartedAt);
      problems.push(
        alive
          ? {
              key: "pckt-slow",
              text: `Le worker pckt est vivant mais son passage en cours dure depuis ${fmtMin(tickAge)} sans aboutir (${hb?.progress ?? 0} produits traités, dernier passage complet il y a ${fmtMin(okAge)}). Les prix arrivent au compte-gouttes : base lente ou vague trop grosse.`,
            }
          : {
              key: "pckt-worker",
              text: `Le worker pckt (flux de prix StockX) n'a pas réussi de passage depuis ${fmtMin(okAge)} et ne donne plus signe de vie depuis ${fmtMin(hbAge)}${cp?.lastError ? ` (dernière erreur : ${cp.lastError.slice(0, 160)})` : ""}.`,
            }
      );
    }
    // GOAT prices (worker-goat-prices): silent for a day, they leave the shop on their own after 36 h.
    if (existsSync(GOAT_CHECKPOINT)) {
      const goat = readJsonFile<{ lastOkAt?: string | null; lastError?: string | null }>(GOAT_CHECKPOINT);
      const goatAge = ageMin(goat?.lastOkAt);
      facts.goat = { lastOkAgeMin: Number.isFinite(goatAge) ? Math.round(goatAge) : null, lastError: goat?.lastError ?? null };
      if (goatAge > 26 * 60) {
        problems.push({ key: "goat-worker", text: `Prix GOAT plus relus depuis ${fmtMin(goatAge)}${goat?.lastError ? ` (${goat.lastError.slice(0, 160)})` : ""}. Au bout de 36 h les prix reviennent à StockX tout seuls.` });
      }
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

  await guarded("kickdb", async () => {
    const [kick] = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '120s'`);
        return tx.$queryRawUnsafe<Array<{ n: number; stale: number }>>(`
          SELECT count(*)::int AS n,
                 count(*) FILTER (WHERE p."lastFetchedAt" IS NULL
                                   OR p."lastFetchedAt" < now() - interval '26 hours')::int AS stale
          FROM "ShopifySyncState" s
          JOIN "KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
          WHERE s."syncStatus" = 'synced' AND COALESCE(p."notFound", false) = false`);
      },
      { timeout: 150_000 }
    );
    facts.kickdb = kick;
    if (kick && kick.n > 0 && kick.stale / kick.n > 0.05) {
      problems.push({
        key: "kickdb",
        text: `${kick.stale} produits Shopify sur ${kick.n} (${Math.round((kick.stale / kick.n) * 100)} %) n'ont pas été relus depuis plus de 26 h. Le balayage périodique du worker pckt (worker-pckt-changes) prend du retard.`,
      });
    }
  });

  await guarded("publish", async () => {
    // Bounded: we only need to know whether the backlog is above the alert threshold.
    const backlog = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '120s'`);
        return tx.$queryRawUnsafe<Array<{ n: number }>>(`
          SELECT count(*)::int AS n FROM (
            SELECT 1
            FROM "SupplierVariant" sv
            JOIN "ChannelListingState" cls
              ON cls.channel = 'SHOPIFY' AND cls."supplierVariantId" = sv."supplierVariantId"
            WHERE sv."updatedAt" > now() - interval '6 hours'
              AND sv."updatedAt" < now() - interval '45 minutes'
              AND sv."supplierVariantId" LIKE 'stx_%'
              AND sv.stock > 0
              AND cls."lastSyncedAt" < sv."updatedAt"
            LIMIT ${BACKLOG_COUNT_CAP + 1}
          ) t`);
      },
      { timeout: 150_000 }
    );
    const n = backlog[0]?.n ?? 0;
    facts.publishBacklog = n > BACKLOG_COUNT_CAP ? `>${BACKLOG_COUNT_CAP}` : n;
    if (n > 2000) {
      problems.push({
        key: "publish",
        text: `${n > BACKLOG_COUNT_CAP ? `Plus de ${BACKLOG_COUNT_CAP}` : n} tailles changées en base depuis plus de 45 min ne sont pas encore passées sur Shopify. Vérifier shopify-price-publish-cron.sh (/var/log/resell/shopify-price-publish.log).`,
      });
    }
  });

  await guarded("galaxus", async () => {
    const lastFeed = await (prisma as any).galaxusFeedRun.findFirst({
      where: { success: true, scope: { in: ["stock-price", "stock", "full"] } },
      orderBy: { finishedAt: "desc" },
      select: { finishedAt: true },
    });
    const feedAgeMin = lastFeed?.finishedAt ? (Date.now() - new Date(lastFeed.finishedAt).getTime()) / 60_000 : Infinity;
    facts.galaxusFeedAgeMin = Number.isFinite(feedAgeMin) ? Math.round(feedAgeMin) : null;
    if (feedAgeMin > 180) {
      problems.push({
        key: "galaxus",
        text: `Dernier envoi stock/prix Galaxus réussi il y a ${fmtMin(feedAgeMin)}.`,
      });
    }
  });

  return { problems, facts };
}

type State = { keys: string; sentAt: number };

function loadState(): State | null {
  return readJsonFile<State>(STATE_PATH);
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
  .catch(async (err) => {
    console.error("[PRICE_WATCHDOG] failed", err);
    process.exitCode = 1;
    // The watchdog itself is down: say so once per 6 h, otherwise nothing ever tells anyone.
    const bucket = Math.floor(Date.now() / REMIND_MS);
    await notifyNtfy({
      title: "Watchdog prix en panne",
      message: `price-freshness-watchdog a planté : ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
      priority: "high",
      tags: ["warning"],
      dedupeKey: `price-watchdog-broken:${bucket}`,
    });
  })
  .finally(() => prisma.$disconnect());
