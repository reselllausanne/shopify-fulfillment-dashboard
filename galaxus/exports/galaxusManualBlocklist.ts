import categoryBlocklist from "@/galaxus/exports/galaxusCategoryBlocklist.json";

/** Rows removed from Galaxus by hand (ProviderKey, any supplier). */
const GALAXUS_MANUAL_BLOCKLIST = new Set<string>([
  // Takashi Murakami Flower Plush 30 cm Rainbow/Yellow/White (Galaxus 75458067, 2026-10-14)
  "STX_4560157584359",
  "STX_4580796822667",
  // Jellycat soft toys — Galaxus complaint (Tali, 2026-10-27); also covered by assortment plush rule
  "STX_670983164428", // Bashful Bunny 'Snow Suit' Plush
  "STX_670983109511", // Amuseables Cloud Plush
  "WEL_196744024119", // TeeTurtle Plushieverse Spongebob blind box
  // Supreme Hanes Boxer Briefs (4 Pack) White XXL — no physical stock (2026-11-06)
  "STX_0888977784846",
  // Owner 2026-12-14: Galaxus warehouse kept ordering them by the dozen (orders 215730201, 215946626, 216159594),
  // nothing left on the shelves: sold out on Galaxus, the open orders are bought.
  "STX_623555572947", // Arc'teryx Bird Head Toque Beanie Arctic Silk/Rune
  "STX_198480965312", // Nike Varsity Elite Backpack White/Black/Metallic Silver
]);

/**
 * Category cleanup snapshot (2026-10-14 review): ProviderKeys grouped by category
 * (home/kitchen, bike drivetrain without sales, forks/shocks/bearings, camping,
 * lubes/cleaners, plush priced > 3x retail; round 2: tyres, wheels, bike tools/pumps/locks/racks,
 * StockX toys/books/balls; 2026-11-02 NER bike parts, racks, dry sacks,
 * toiletry bags, Lenz packs). New catalog rows are not covered.
 */
const GALAXUS_CATEGORY_BLOCKLIST = new Map<string, string>(
  Object.entries(categoryBlocklist as Record<string, string[]>).flatMap(([category, keys]) =>
    keys.map((key) => [key.toUpperCase(), category] as [string, string])
  )
);

export function isGalaxusManuallyBlocked(providerKey: string | null | undefined): boolean {
  return GALAXUS_MANUAL_BLOCKLIST.has(String(providerKey ?? "").trim().toUpperCase());
}

export function galaxusCategoryBlocklistCategory(providerKey: string | null | undefined): string | null {
  return GALAXUS_CATEGORY_BLOCKLIST.get(String(providerKey ?? "").trim().toUpperCase()) ?? null;
}
