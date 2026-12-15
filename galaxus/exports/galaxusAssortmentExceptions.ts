/**
 * Galaxus assortment exception ledger (Tali / category-management trail).
 *
 * Source of truth for every deliberate hole in fashion-only / supplier-disabled /
 * price-cap policy. Add a row whenever we contourne a gate for a SKU trial.
 *
 * Policy-wide holes (e.g. all LEGO vs 300 CHF cap) live in
 * {@link GALAXUS_POLICY_EXCEPTIONS}. Per-SKU holes in
 * {@link GALAXUS_ASSORTMENT_EXCEPTIONS}.
 *
 * Mail dump: `npx tsx scripts/print-galaxus-assortment-exceptions.ts`
 */

export type GalaxusGateId =
  | "fashion_only"
  | "supplier_disabled"
  | "price_cap_300"
  | "category_block"
  | "hobby_toy"
  | "stx_nonfocus_over_500";

export type GalaxusAssortmentExceptionReason =
  | "sold_before"
  | "market_gap"
  | "overpriced_rivals"
  | "manual_trial"
  | "partner_request"
  | "policy";

export type GalaxusAssortmentException = {
  /** Provider key as written to Galaxus feeds (e.g. BWZ_5060…). */
  providerKey: string;
  gtin?: string;
  title: string;
  supplierKey: string;
  /** Which assortment gates this row punches through. */
  gates: GalaxusGateId[];
  /** Bypass galaxusDisabledSuppliers (default includes whole BWZ). */
  bypassSupplierDisabled?: boolean;
  /** Bypass fashion-only filter for this provider key. */
  bypassFashionOnly?: boolean;
  /** Bypass galaxusCategoryBlocklist.json for this provider key. */
  bypassCategoryBlock?: boolean;
  /** Bypass hobby_toy block (e.g. console kind) for this provider key. */
  bypassHobbyToy?: boolean;
  /** Bypass absolute consumer price cap (GALAXUS_MAX_RETAIL_CHF) for this provider key. */
  bypassPriceCap?: boolean;
  /** Bypass STX NONFOCUS_OVER_500 gate in stxFeedGate.ts for this provider key. */
  bypassStxFeedGate?: boolean;
  reason: GalaxusAssortmentExceptionReason;
  /** Free-text: buy source, MOQ, target sell, hypothesis. */
  note: string;
  /** ISO date added (YYYY-MM-DD). */
  addedAt: string;
  /** Optional review / kill date. */
  reviewAt?: string;
  active: boolean;
};

/** Policy-level exceptions (not a single ProviderKey). */
export type GalaxusPolicyException = {
  id: string;
  title: string;
  gates: GalaxusGateId[];
  reason: GalaxusAssortmentExceptionReason;
  note: string;
  addedAt: string;
  reviewAt?: string;
  active: boolean;
};

/** Active + historical per-SKU ledger. Prefer active:true for live feed holes. */
export const GALAXUS_ASSORTMENT_EXCEPTIONS: GalaxusAssortmentException[] = [
  {
    providerKey: "STX_041604418976",
    gtin: "041604418976",
    title: "Stanley Chocolate Flowstate Quencher 40oz",
    supplierKey: "stx",
    gates: ["fashion_only"],
    bypassFashionOnly: true,
    reason: "sold_before",
    note: "Non-fashion keep — sold on Galaxus before fashion-only filter.",
    addedAt: "2026-10-13",
    active: true,
  },
  {
    providerKey: "BWZ_5060420232721",
    gtin: "5060420232721",
    title: "Lansinoh Intim-Dusche / Post-Birth Wash Bottle",
    supplierKey: "bwz",
    gates: ["supplier_disabled", "fashion_only"],
    bypassSupplierDisabled: true,
    bypassFashionOnly: true,
    reason: "manual_trial",
    note: "Redcare rebuy trial; sold B2B Sep 2026 @ CHF 13 net; MOQ 5. Not a permanent BWZ reopen. Monday 2026-10-26 rollback — BWZ stays disabled.",
    addedAt: "2026-10-23",
    reviewAt: "2026-10-26",
    active: false,
  },
  {
    providerKey: "BWZ_5060420233353",
    gtin: "5060420233353",
    title: "Lansinoh HPA Lanolin Brustwarzencreme 10 ml",
    supplierKey: "bwz",
    gates: ["supplier_disabled", "fashion_only", "category_block"],
    bypassSupplierDisabled: true,
    bypassFashionOnly: true,
    bypassCategoryBlock: true,
    reason: "overpriced_rivals",
    note: "Live Galaxus CHF 29.99 incl; our formula ~17.24; BWZ/Redcare buy ~8.80–8.95. Sister SKU to Intim-Dusche trial. Monday 2026-10-26 rollback — BWZ stays disabled.",
    addedAt: "2026-10-23",
    reviewAt: "2026-10-26",
    active: false,
  },
  {
    providerKey: "STX_673419130585",
    gtin: "673419130585",
    title: "LEGO Creator Expert Taj Mahal Set 10189",
    supplierKey: "stx",
    gates: ["price_cap_300"],
    bypassFashionOnly: false,
    reason: "manual_trial",
    note: "Force-imported from StockX (standard lane). Monday 2026-10-26 rollback — absolute 300 CHF cap applies again (LEGO kind price-cap hole closed).",
    addedAt: "2026-10-23",
    reviewAt: "2026-10-26",
    active: false,
  },
  {
    providerKey: "STX_5702018066386",
    gtin: "5702018066386",
    title: "LEGO Art: Gustav Klimt The Kiss Set #31221",
    supplierKey: "stx",
    gates: ["price_cap_300"],
    bypassFashionOnly: false,
    reason: "manual_trial",
    note: "Buy lego.com CHF 329; manualLock qty1 sell ex 419 / SRP 452.95. Monday 2026-10-26 rollback — absolute 300 CHF cap applies again.",
    addedAt: "2026-10-23",
    reviewAt: "2026-10-26",
    active: false,
  },
  {
    providerKey: "REI_0812674025278",
    gtin: "0812674025278",
    title: "NVIDIA Jetson Orin Nano Super Dev kit, 8 Go DDR5",
    supplierKey: "rei",
    gates: ["supplier_disabled"],
    bypassSupplierDisabled: true,
    reason: "market_gap",
    note: "Only REI row kept. Reichelt CHF 557.82 incl VAT. Feed 599 ex VAT. Rest of REI is supplier_disabled.",
    addedAt: "2026-11-02",
    active: true,
  },
  {
    providerKey: "WEL_5706569337049",
    gtin: "5706569337049",
    title: "Card Drawers: Dragon Shield - Fortress 4H White",
    supplierKey: "wel",
    gates: ["supplier_disabled", "fashion_only", "hobby_toy"],
    bypassSupplierDisabled: true,
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "partner_request",
    note: "2026-11-26: 6 pcs physical at Bussigny; manualLock price 39, manualStock 6. Only this WEL row kept; rest of WEL stays delisted.",
    addedAt: "2026-11-26",
    active: true,
  },
  {
    providerKey: "STX_0711719577171",
    gtin: "0711719577171",
    title: "Sony PlayStation 5 Slim Disc Edition",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy", "price_cap_300", "stx_nonfocus_over_500"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    bypassPriceCap: true,
    bypassStxFeedGate: true,
    reason: "overpriced_rivals",
    note: "Galaxus 39726201 (rival CHF 1199 incl). Manual STX row qty 1; PurchasePriceExclVat 1023.55 (1000 net after 2.3% VAT) / SRP 1106.45.",
    addedAt: "2026-11-26",
    active: true,
  },
  {
    providerKey: "STX_0711719577294",
    gtin: "0711719577294",
    title: "Sony PlayStation 5 Slim Digital Edition",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy", "price_cap_300", "stx_nonfocus_over_500"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    bypassPriceCap: true,
    bypassStxFeedGate: true,
    reason: "overpriced_rivals",
    note: "Galaxus 39726222 (rival CHF 1099 incl). Manual STX row qty 1; PurchasePriceExclVat 870.02 (850 net after 2.3% VAT) / SRP 940.50.",
    addedAt: "2026-11-26",
    active: true,
  },
  {
    providerKey: "STX_711719072676",
    gtin: "711719072676",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition Black",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "2026-12-10: KickDB UPC. Shelf 189 incl (174.84 ex VAT), qty 2, express/DD. Sold out → normal delivery at StockX standard price.",
    addedAt: "2026-12-10",
    active: true,
  },
  {
    providerKey: "STX_0711719072676",
    gtin: "0711719072676",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition Black",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "Same black GTA DualSense, UPC padded to EAN-13.",
    addedAt: "2026-12-10",
    active: true,
  },
  {
    providerKey: "STX_4948872417518",
    gtin: "4948872417518",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition Black",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "Same black GTA DualSense, JP EAN-13 on the StockX variant.",
    addedAt: "2026-12-10",
    active: true,
  },
  {
    providerKey: "STX_711719072683",
    gtin: "711719072683",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition White",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "2026-12-10: KickDB UPC. Shelf 189 incl (174.84 ex VAT), qty 2, express/DD. Sold out → normal delivery at StockX standard price.",
    addedAt: "2026-12-10",
    active: true,
  },
  {
    providerKey: "STX_0711719072683",
    gtin: "0711719072683",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition White",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "Same white GTA DualSense, UPC padded to EAN-13.",
    addedAt: "2026-12-10",
    active: true,
  },
  {
    providerKey: "STX_4948872417495",
    gtin: "4948872417495",
    title: "Sony PlayStation 5 Controller Grand Theft Auto Edition White",
    supplierKey: "stx",
    gates: ["fashion_only", "hobby_toy"],
    bypassFashionOnly: true,
    bypassHobbyToy: true,
    reason: "manual_trial",
    note: "Same white GTA DualSense, JP EAN-13 on the StockX variant.",
    addedAt: "2026-12-10",
    active: true,
  },
];

/**
 * Category / kind holes that are not a single ProviderKey (still tell Tali).
 */
export const GALAXUS_POLICY_EXCEPTIONS: GalaxusPolicyException[] = [
  {
    id: "lego_price_cap",
    title: "All LEGO sets (product kind = lego)",
    gates: ["price_cap_300"],
    reason: "policy",
    note: "Re-enabled 2026-11-24: LEGO-brand sets use a 1000 CHF cap instead of the 300 CHF one (Christmas long tail; price = StockX cost + margin, not aligned to Galaxus). Earlier trial rolled back 2026-10-26.",
    addedAt: "2026-11-24",
    reviewAt: "2026-12-24",
    active: true,
  },
  {
    id: "lego_temp_delist",
    title: "All LEGO sets relisted 2026-11-24 (product kind = lego, fashion-only exempt)",
    gates: ["fashion_only"],
    reason: "policy",
    note: "Relisted 2026-11-24 for Christmas long tail: lego restored in FASHION_EXEMPT_KINDS, kind block removed. Sell price stays ours (above Galaxus retail on purpose: only shows when Galaxus stock out).",
    addedAt: "2026-11-09",
    reviewAt: "2026-12-01",
    active: true,
  },
  {
    id: "wel_delist",
    title: "WellPlayed (WEL) whole supplier delisted",
    gates: ["supplier_disabled", "fashion_only"],
    reason: "policy",
    note: "2026-11-09: add wel to GALAXUS_DISABLED_SUPPLIERS default (bwz,rei,wel) + drop from FASHION_EXEMPT_SUPPLIERS. Stock feed zeros qty. Re-enable: remove wel from default disabled list + restore wel in FASHION_EXEMPT_SUPPLIERS.",
    addedAt: "2026-11-09",
    reviewAt: "2026-12-01",
    active: true,
  },
  {
    id: "exl_delist",
    title: "Ex Libris (EXL) whole supplier delisted",
    gates: ["supplier_disabled"],
    reason: "policy",
    note: "2026-11-11: add exl to GALAXUS_DISABLED_SUPPLIERS default (bwz,rei,wel,exl). Stock zeros + offer omit; master/specs builders skip EXL; scrape-cron SCRAPER_CRON_SKIP default includes exl. Re-enable: remove exl from disabled default + SCRAPER_CRON_SKIP + master skip.",
    addedAt: "2026-11-11",
    reviewAt: "2026-12-15",
    active: true,
  },
  {
    id: "hard_remove_alt_haw_ven_wrk_fan_bae_bwz",
    title: "ALT / HAW / VEN / WRK / FAN / BAE / BWZ (+EXL) removed from ALL Galaxus feeds",
    gates: ["supplier_disabled"],
    reason: "policy",
    note: "2026-11-11: Galaxus flagged wrong category paths (Hot Wheels as Sneakers). Not used before next year: default GALAXUS_DISABLED_SUPPLIERS now bwz,rei,wel,exl,alt,haw,ven,wrk,fan,bae; master/specs builders, alternatives, snapshot streams and the COPY dump skip them (hardRemovedSuppliers.ts). Scraped data stays in DB. Re-enable: drop keys from the disabled default + GALAXUS_HARD_REMOVE_CANDIDATES + dump script regex, then rebuild snapshots.",
    addedAt: "2026-11-11",
    reviewAt: "2027-01-15",
    active: true,
  },
  {
    id: "hobby_toy_delist",
    title: "Hobby / toy sweep (TCG, games, dolls, fidget, helmets, ASUS, …)",
    gates: ["fashion_only"],
    reason: "policy",
    note: "2026-11-09: block reason hobby_toy — tradingcard/controller/board/card/rpg/miniature/dice/playmat/game_accessory/puzzle/book/coin kinds + title patterns (fidget, squishy, dolls, advent, keyholder, bike basket, vinyl, PS5 cover, helmet, pocket knife/Taschenmesser) + ASUS brand. Fashion collabs (Pokémon sneakers, Nike Pocket Knife DM) stay. Console added 2026-11-16 (see console_delist).",
    addedAt: "2026-11-09",
    reviewAt: "2026-12-01",
    active: true,
  },
  {
    id: "console_delist",
    title: "Gaming consoles + DualSense classified as console (product kind = console)",
    gates: ["fashion_only"],
    reason: "policy",
    note: "2026-11-16: drop console from FASHION_EXEMPT_KINDS + add to HOBBY_TOY_BLOCKED_KINDS. DualSense titles with PlayStation in name were kept via console kind. Classifier now prefers controller over console when both match. Re-enable: restore console in FASHION_EXEMPT_KINDS and remove from HOBBY_TOY_BLOCKED_KINDS.",
    addedAt: "2026-11-16",
    reviewAt: "2026-12-15",
    active: true,
  },
  {
    id: "sm_product_type_delist",
    title: "Galaxus Product types from SM remove xlsx (132 leaves)",
    gates: ["fashion_only"],
    reason: "partner_request",
    note: "2026-11-10: Product type to remove - SM.xlsx → block reason product_type_block (supplierProductType + category path segments + synonyms). Includes Smartwatch / Portemonnaie / bike tools / toys not covered by path leaf alone.",
    addedAt: "2026-11-10",
    reviewAt: "2026-12-15",
    active: true,
  },
];

function activeSkuExceptions(): GalaxusAssortmentException[] {
  return GALAXUS_ASSORTMENT_EXCEPTIONS.filter((e) => e.active);
}

function activePolicyExceptions(): GalaxusPolicyException[] {
  return GALAXUS_POLICY_EXCEPTIONS.filter((e) => e.active);
}

export function galaxusFashionExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassFashionOnly || e.gates.includes("fashion_only"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function galaxusDisabledSupplierExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassSupplierDisabled || e.gates.includes("supplier_disabled"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function galaxusCategoryBlockExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassCategoryBlock || e.gates.includes("category_block"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function galaxusHobbyToyExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassHobbyToy || e.gates.includes("hobby_toy"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function galaxusPriceCapExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassPriceCap || e.gates.includes("price_cap_300"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function galaxusStxFeedGateExemptProviderKeys(): ReadonlySet<string> {
  return new Set(
    activeSkuExceptions()
      .filter((e) => e.bypassStxFeedGate || e.gates.includes("stx_nonfocus_over_500"))
      .map((e) => e.providerKey.trim().toUpperCase())
  );
}

export function findGalaxusAssortmentException(
  providerKey: string | null | undefined
): GalaxusAssortmentException | null {
  const key = String(providerKey ?? "")
    .trim()
    .toUpperCase();
  if (!key) return null;
  return activeSkuExceptions().find((e) => e.providerKey.trim().toUpperCase() === key) ?? null;
}

const GATE_LABEL: Record<GalaxusGateId, string> = {
  fashion_only: "fashion-only (non-Mode blocked)",
  supplier_disabled: "supplier disabled (BWZ default off)",
  price_cap_300: "absolute price cap (GALAXUS_MAX_RETAIL_CHF, default 300)",
  category_block: "category cleanup blocklist (galaxusCategoryBlocklist.json)",
  hobby_toy: "hobby / toy block (incl. gaming consoles)",
  stx_nonfocus_over_500: "STX non-focus brand > 500 CHF feed gate",
};

/** Plain-text body for Tali / category email. */
export function formatGalaxusAssortmentExceptionsMail(options?: {
  includeInactive?: boolean;
}): string {
  const includeInactive = Boolean(options?.includeInactive);
  const skus = includeInactive
    ? GALAXUS_ASSORTMENT_EXCEPTIONS
    : activeSkuExceptions();
  const policies = includeInactive
    ? GALAXUS_POLICY_EXCEPTIONS
    : activePolicyExceptions();

  const lines: string[] = [
    "Galaxus assortment exceptions (gate bypasses)",
    `Generated: ${new Date().toISOString().slice(0, 10)}`,
    "",
    "=== Policy-level ===",
  ];

  if (policies.length === 0) {
    lines.push("(none)");
  } else {
    for (const p of policies) {
      lines.push(
        `- [${p.active ? "ACTIVE" : "off"}] ${p.title}`,
        `  Gates: ${p.gates.map((g) => GATE_LABEL[g]).join("; ")}`,
        `  Reason: ${p.reason} · added ${p.addedAt}${p.reviewAt ? ` · review ${p.reviewAt}` : ""}`,
        `  Note: ${p.note}`,
        ""
      );
    }
  }

  lines.push("=== Per-SKU ===");
  if (skus.length === 0) {
    lines.push("(none)");
  } else {
    for (const e of skus) {
      lines.push(
        `- [${e.active ? "ACTIVE" : "off"}] ${e.title}`,
        `  Key: ${e.providerKey}${e.gtin ? ` · GTIN ${e.gtin}` : ""} · supplier ${e.supplierKey}`,
        `  Gates: ${e.gates.map((g) => GATE_LABEL[g]).join("; ")}`,
        `  Reason: ${e.reason} · added ${e.addedAt}${e.reviewAt ? ` · review ${e.reviewAt}` : ""}`,
        `  Note: ${e.note}`,
        ""
      );
    }
  }

  lines.push(
    "Source: galaxus/exports/galaxusAssortmentExceptions.ts",
    "Dump: npx tsx scripts/print-galaxus-assortment-exceptions.ts"
  );
  return lines.join("\n");
}
