/**
 * Durable Galaxus policy: WEL Pokémon is never sent in any feed
 * (stock / price / master / specs), including new scrapes.
 *
 * Applied in `accumulateBestCandidates` (live export + snapshot rebuild)
 * and again in `runFeedUpload` so a stale snapshot cannot reintroduce rows.
 */
import { prisma } from "@/app/lib/prisma";
import { withTransientDbRetry } from "@/galaxus/exports/transientDbRetry";
import { feedGateKeysCacheMs, memoizeAsyncWithTtl } from "@/galaxus/exports/ttlMemo";

const POKEMON_RE = /pok[eé]mon/;

export function isWelSupplierKey(input: {
  supplierKey?: string | null;
  providerKey?: string | null;
  supplierVariantId?: string | null;
}): boolean {
  const keys = [input.supplierKey, input.providerKey, input.supplierVariantId]
    .map((value) => String(value ?? "").trim().toLowerCase())
    .filter(Boolean);
  return keys.some((key) => key === "wel" || key.startsWith("wel_") || key.startsWith("wel:"));
}

/** WEL title/brand match for Pokémon omit. */
export function isWelCardOmitTitle(name: string, brand: string): boolean {
  const text = `${name} ${brand}`.toLowerCase();
  return POKEMON_RE.test(text);
}

export function shouldOmitWelPokemonFromGalaxusFeed(input: {
  supplierKey?: string | null;
  providerKey?: string | null;
  supplierVariantId?: string | null;
  title?: string | null;
  brand?: string | null;
  extraText?: string | null;
}): boolean {
  if (!isWelSupplierKey(input)) return false;
  return isWelCardOmitTitle(`${input.title ?? ""} ${input.extraText ?? ""}`, input.brand ?? "");
}

export async function loadWelCardOmitProviderKeys(): Promise<Set<string>> {
  // Callers add to / iterate the set: hand out a copy, keep the memoized one intact.
  return new Set(await welCardOmitKeysMemo.get());
}

/** Test helper. */
export function __resetWelCardOmitKeysCache() {
  welCardOmitKeysMemo.reset();
}

/** Reused for a few minutes inside the worker (GALAXUS_FEED_GATE_KEYS_CACHE_MS, default 10 min, 0 = off). */
const welCardOmitKeysMemo = memoizeAsyncWithTtl(queryWelCardOmitProviderKeys, feedGateKeysCacheMs);

async function queryWelCardOmitProviderKeys(): Promise<Set<string>> {
  // Served by partial index SupplierVariant_wel_providerKey_idx (same ILIKE predicate; ~9k rows).
  // - Under nightly load the default statement_timeout killed master/specs rebuilds (Nov 4).
  // - Prisma interactive transaction has a 5s default timeout which also killed it (Nov 5),
  //   hence the explicit transaction timeout below.
  // The timeout is SET LOCAL inside a transaction: `prisma` goes through the transaction
  // pooler, where a session-level SET stays on the server backend and is handed to whichever
  // client gets it next (same mechanism as the read-only incident of 2026-12-10), and the
  // RESET that followed could land on a different backend.
  const rows = await withTransientDbRetry("wel-card-omit-keys", () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '600s'`);
        return tx.$queryRawUnsafe<
          Array<{ providerKey: string | null; supplierProductName: string | null; supplierBrand: string | null }>
        >(
          `SELECT "providerKey", "supplierProductName", "supplierBrand"
           FROM "SupplierVariant"
           WHERE "providerKey" ILIKE 'WEL\\_%'
             AND (
               COALESCE("supplierProductName",'') ~* 'pok.?mon'
               OR COALESCE("supplierBrand",'') ~* 'pok.?mon'
             )`
        );
      },
      { timeout: 600_000, maxWait: 30_000 }
    )
  );
  const out = new Set<string>();
  for (const row of rows) {
    const key = String(row.providerKey ?? "").trim();
    if (!key) continue;
    if (
      shouldOmitWelPokemonFromGalaxusFeed({
        providerKey: key,
        title: row.supplierProductName,
        brand: row.supplierBrand,
      })
    ) {
      out.add(key);
    }
  }
  return out;
}
