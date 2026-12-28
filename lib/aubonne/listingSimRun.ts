/** One round of the dry run: scanned styles with a price → read again at Nike → note the changes. */
import { prisma } from "@/app/lib/prisma";
import { SIM, readSimState, simRound, writeSim, type SimStyle } from "./listingSim";
import { checkStyle, loadStyleMeta } from "./nikeStoreStock";
import { scanAubonneCode } from "./opportunity";
import { readScans } from "./scanLog";

async function scannedPrices(): Promise<Map<string, { priceChf: number; at: string }>> {
  const out = new Map<string, { priceChf: number; at: string }>();
  for (const entry of await readScans()) {
    for (const item of entry.items) if (item.priceChf != null) out.set(item.styleColor, { priceChf: item.priceChf, at: entry.at });
  }
  return out;
}

export async function runListingSim(now = new Date()): Promise<string | null> {
  const prev = await readSimState();
  if (prev && now.getTime() - Date.parse(prev.startedAt) > SIM.days * 86_400_000) return null;
  if (prev && now.getTime() - Date.parse(prev.lastRunAt) < SIM.everyMs) return null;
  const prices = await scannedPrices();
  if (!prices.size) return null;
  const meta = await loadStyleMeta(prisma, [...prices.keys()]);
  const styles: SimStyle[] = [];
  for (const [styleColor, seen] of prices) {
    const checked = (await checkStyle(prisma, styleColor, meta.get(styleColor)).catch(() => "error")) !== "error";
    const scan = checked ? await scanAubonneCode(styleColor).catch(() => null) : null;
    styles.push({
      styleColor,
      tagPriceChf: seen.priceChf,
      priceSeenAt: seen.at,
      checked,
      sizes: (scan?.ok ? scan.sizes : []).map((s) => ({
        gtin: s.gtin,
        sizeEu: s.sizeEu,
        level: s.level,
        sellExVatChf: s.resale.sellExVatChf,
        netRevenueChf: s.resale.netRevenueChf,
      })),
    });
  }
  const { state, events } = simRound(prev, styles, now);
  await writeSim(state, events);
  return `${styles.length} styles, ${Object.keys(state.listed).length} sizes listed (dry run), ${events.length} changes`;
}
