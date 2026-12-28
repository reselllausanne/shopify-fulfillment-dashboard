import { prisma } from "@/app/lib/prisma";
import { loadBlockedKeys } from "@/lib/channelSwitch/blocks";
import { gtinCore, gtinCoreOfProviderKey } from "./gtinElection";

/**
 * Products taken off Galaxus by hand (page « Où c'est en vente »): whatever offer won the barcode, its line goes out
 * with a quantity of 0. The line stays in the file: a missing line would leave the last quantity on sale.
 * An unreadable list throws: the export fails and the last good file stays, instead of putting the products back.
 */
export async function loadGalaxusBlockedKeys(): Promise<Set<string>> {
  return loadBlockedKeys((sql, params = []) => prisma.$queryRawUnsafe(sql, ...params), "GALAXUS");
}

export function zeroBlockedRows<R extends { ProviderKey?: unknown; QuantityOnStock?: unknown }>(input: {
  rows: R[];
  blocked: Set<string>;
  /** Barcode of an offer key, when the export knows it (a key does not always carry its own barcode). */
  gtinOfKey: (providerKey: string) => string | null | undefined;
  zero: (providerKey: string) => R;
}): { rows: R[]; zeroed: string[] } {
  if (!input.blocked.size) return { rows: input.rows, zeroed: [] };
  const zeroed: string[] = [];
  const rows = input.rows.map((row) => {
    const key = String(row.ProviderKey ?? "").trim();
    const cores = [gtinCoreOfProviderKey(key), gtinCore(input.gtinOfKey(key))];
    if (!cores.some((c) => c != null && input.blocked.has(c)) || Number(row.QuantityOnStock) <= 0) return row;
    zeroed.push(key);
    return input.zero(key);
  });
  return { rows, zeroed };
}
