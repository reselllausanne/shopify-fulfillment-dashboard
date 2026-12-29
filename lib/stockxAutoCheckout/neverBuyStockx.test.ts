import { describe, expect, it } from "vitest";
import { isNeverBuyStockx, NEVER_BUY_STOCKX } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import { classifySlugMissingOutcome, isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";

const TITLE = "Nike Varsity Elite Backpack White/Black/Metallic Silver (32 l)";

describe("NEVER_BUY_STOCKX", () => {
  it("lists MPN, STX sku and GTIN", () => {
    const tokens = NEVER_BUY_STOCKX.map((e) => e.token);
    expect(tokens).toEqual(expect.arrayContaining(["HM9965-010", "STX_198480965312", "198480965312"]));
  });

  it("blocks by GTIN, supplier sku, MPN (any case) and shopify-style sku", () => {
    expect(isNeverBuyStockx({ gtin: "198480965312" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ sku: "STX_198480965312" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ supplierPid: "stx_198480965312" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ mpn: "hm9965-010" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ sku: "HM9965-010-OS" }).blocked).toBe(true);
  });

  it("does not block other Nike bags / sneakers (incl. Playful Pink Varsity Elite)", () => {
    expect(
      isNeverBuyStockx({
        title: "Nike Varsity Elite 32L Backpack Playful Pink/Black/Black (32 l)",
        sku: "STX_198481882373",
        gtin: "198481882373",
      }).blocked
    ).toBe(false);
    expect(isNeverBuyStockx({ title: "Air Jordan 1 Retro High OG Chicago", sku: "DZ5485-612-43" }).blocked).toBe(false);
    expect(isNeverBuyStockx({}).blocked).toBe(false);
  });

  it("McQueen Crocs: only our Flash stock (GTIN / 205759-610), Dinoco 213582-90H is bought", () => {
    expect(isNeverBuyStockx({ title: "Crocs Lightning McQueen", sku: "205759-610-42-43" }).blocked).toBe(true);
    expect(
      isNeverBuyStockx({ title: "Crocs Crocband Clog Cars Lightning McQueen Dinoco", sku: "213582-90H-36-37", gtin: "198445511455" }).blocked
    ).toBe(false);
    expect(isNeverBuyStockx({ title: "Crocs Crocband Clog Cars Lightning McQueen Dinoco", sku: "213582-90H-43-44" }).blocked).toBe(false);
  });

  it("blocks Flash McQueen Crocs by GTIN or title, not other Crocs or Alexander McQueen", () => {
    expect(isNeverBuyStockx({ gtin: "191448538825" }).label).toBe("flash_mcqueen_crocs");
    expect(isNeverBuyStockx({ title: "Crocs Lightning McQueen (46, 47)" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Crocs Classic Clog Black" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Crocs Classic Lined Clog NFL Minnesota Vikings" }).blocked).toBe(
      false
    );
    expect(isNeverBuyStockx({ title: "Alexander McQueen Oversized White Black" }).blocked).toBe(false);
  });

  it("blocks Lowmel Sand 38, 39 and 40 by GTIN (even without a title)", () => {
    expect(isNeverBuyStockx({ gtin: "196565724335" }).label).toBe("lowmel_sand_38_39");
    expect(isNeverBuyStockx({ gtin: "196565724373" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ gtin: "196565724380" }).blocked).toBe(true);
  });

  it("blocks every UGG Lowmel, Mini boot and Platform: stock we manage (2026-12-11)", () => {
    for (const title of [
      "Ugg Lowmel (40)",
      "Ugg Lo Lowmel (38)",
      "UGG Lowmel Black (Women's) EU 38",
      "UGG Lowmel Pink Dawn (Kids)",
      "Ugg Women Lowmel Dense Smoke EU 38 (38)",
      "Ugg Classic Mini II (39)",
      "Ugg Classic Ultra Mini Platform (36)",
      "UGG Classic Ultra Mini Platform Boot Chestnut",
      "UGG Classic Mini Dipper (38)",
      "UGG Cityfunc Ultra Mini Boot Black (Women's)",
    ]) {
      expect(isNeverBuyStockx({ title }).blocked, title).toBe(true);
    }
    expect(isNeverBuyStockx({ sku: "1016222-CHE-39" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Ugg Classic Ultra Mini (38)" }).label).toBe("classic_ultra_mini");
    expect(isNeverBuyStockx({ sku: "1137391-BLK" }).blocked).toBe(true);
  });

  it("Bailey Bow is bought on StockX (2026-12-17)", () => {
    expect(isNeverBuyStockx({ title: "Ugg Mini Bailey Bow II (38)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Bailey Bow II Boot Chestnut (Women's)" }).blocked).toBe(false);
  });

  it("Galaxus direct delivery buys UGG stock lines; warehouse keeps the rule (2026-12-17)", () => {
    for (const title of ["Ugg Lowmel (40)", "Ugg Classic Ultra Mini (39)", "Ugg Classic Mini Dipper (37)", "Ugg Mini Bailey Button II (37)"]) {
      expect(isNeverBuyStockx({ title }, { directDelivery: true }).blocked, title).toBe(false);
      expect(isNeverBuyStockx({ title }).blocked, title).toBe(true);
    }
    expect(isNeverBuyStockx({ gtin: "196565724335" }, { directDelivery: true }).blocked).toBe(false);
    // Non-UGG rules still apply on direct delivery.
    expect(isNeverBuyStockx({ title: "Arc'teryx Bird Head Toque (One size)" }, { directDelivery: true }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "SAXX Boxer Vibe Xtra Soft" }, { directDelivery: true }).blocked).toBe(true);
    expect(isNeverBuyStockx({ gtin: "191448538825" }, { directDelivery: true }).blocked).toBe(true);
  });

  it("UGG collaborations are bought, also when the name says Mini or Platform (2026-12-29)", () => {
    expect(isNeverBuyStockx({ title: "UGG Classic Ultra Mini Boot Palace Navy Camo", sku: "1172071-BCM-42" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ sku: "1172071-BCM-42" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Classic Ultra Mini Boot Madhappy Calm (Women's)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Classic Mini Boot Reese Cooper Black" }).blocked).toBe(false);
    // A collab word does not open the other rules.
    expect(isNeverBuyStockx({ title: "Supreme Big Logo Beanie Red" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Classic Ultra Mini Boot Black" }).blocked).toBe(true);
  });

  it("keeps other UGG and non-UGG minis buyable", () => {
    expect(isNeverBuyStockx({ title: "UGG Tasman Slipper Chestnut (Women's)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Ugg Tazz Slipper Mustard Seed (Women's) (40)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "LEGO Mini Cooper 10242" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike Air Max Plus Obsidian" }).blocked).toBe(false);
  });

  it("feeds isClearlyNotStockxBuyable (even with a StockX-plausible title) and skips slug-missing", () => {
    const hit = isClearlyNotStockxBuyable({ title: `${TITLE} Jordan Dunk`, sku: "STX_198480965312" });
    expect(hit.notBuyable).toBe(true);
    expect(hit.label).toBe("nike_varsity_elite_backpack_hm9965");
    expect(isClearlyNotStockxBuyable({ title: TITLE, gtin: "198480965312" }).notBuyable).toBe(true);
    expect(classifySlugMissingOutcome({ title: TITLE, sku: "HM9965-010" })).toBe("skipped");
  });
});

describe("Dunk Low Khaki Leopard IM6687-262 (user 2026-12-28)", () => {
  it("blocks the style, the Galaxus color title, and the size 39 GTIN", () => {
    const lines = [
      { title: "Nike Dunk Low Retro Khaki Team Red Pearl White (Women's) (39)", gtin: "198486346405" },
      { title: "Nike Dunk Low Retro (39)", gtin: "198486346405", sku: "STX_198486346405" },
      { title: "Nike Dunk Low Khaki Leopard", sku: "IM6687-262" },
      { title: "Nike Dunk Low Retro (38)", gtin: "198486349536" },
    ];
    for (const line of lines) {
      expect(isNeverBuyStockx(line).label, line.title).toBe("nike_dunk_khaki_leopard_im6687");
      expect(isNeverBuyStockx(line, { directDelivery: true }).label, line.title).toBe("nike_dunk_khaki_leopard_im6687");
    }
  });

  it("leaves other Dunks buyable", () => {
    expect(isNeverBuyStockx({ title: "Nike Dunk Low Retro (39)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike SB Dunk Low The Wizard of Oz Poppy Field (37.5)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike Dunk High I Got Next (44)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike Dunk Low Retro QS (48.5)" }).blocked).toBe(false);
  });
});

describe("beanies / toques (user 2026-12-15)", () => {
  it("blocks beanie, toque, bonnet, mütze, watch cap", () => {
    for (const title of [
      "Arc'teryx Bird Head Toque (One size)",
      "Supreme New Era Box Logo Beanie (FW24) Stone",
      "Columbia Whirlibird Watch Cap Beanie",
      "Bonnet Nike NSW Black",
      "The North Face Mütze TNF Black",
    ]) {
      expect(isNeverBuyStockx({ title }).blocked, title).toBe(true);
      expect(isNeverBuyStockx({ title }).label, title).toBe("beanie_hat");
    }
  });

  it("leaves sneakers and non-hat apparel buyable", () => {
    expect(isNeverBuyStockx({ title: "Nike Air Max Plus Black Blue Crystal", sku: "FZ3898-001-43" }).blocked).toBe(
      false
    );
    expect(isNeverBuyStockx({ title: "Arc'teryx Beta Jacket Black" }).blocked).toBe(false);
  });
});

describe("Nike Pro Hyperwarm Hood Black/White (own stock)", () => {
  it("blocks the Galaxus short title by GTIN and the StockX titles by name", () => {
    expect(isNeverBuyStockx({ title: "Nike Pro Therma-Fit", gtin: "887791072221" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Nike Pro Therma-Fit", sku: "STX_887791072221" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Nike Pro THERMA-FIT Hyperwarm Hood Black/White" }).blocked).toBe(true);
  });

  it("leaves the White/Black colorway, other Therma-FIT and hoodies buyable", () => {
    expect(isNeverBuyStockx({ title: "Nike Pro Hyperwarm Hood Balaclava White/Black" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike Pro Therma-Fit", gtin: "196975000000" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Nike Tech Fleece Hoodie Black" }).blocked).toBe(false);
  });
});

describe("runtime never-buy file", () => {
  it("parses objects and plain strings, drops short tokens and junk", async () => {
    const { parseRuntimeNeverBuy } = await import("@/lib/stockxAutoCheckout/neverBuyStockx");
    expect(
      parseRuntimeNeverBuy(JSON.stringify([{ token: "DD1391-100", label: "panda_stock" }, "195866143468", "Nike", { label: "x" }, 42]))
    ).toEqual([
      { token: "DD1391-100", label: "panda_stock" },
      { token: "195866143468", label: "runtime:195866143468" },
    ]);
    expect(parseRuntimeNeverBuy("not json")).toEqual([]);
    expect(parseRuntimeNeverBuy('{"token":"DD1391-100"}')).toEqual([]);
  });

  it("blocks tokens from the file and picks up edits without restart", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { isNeverBuyStockx } = await import("@/lib/stockxAutoCheckout/neverBuyStockx");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neverbuy-"));
    const file = path.join(dir, "stockx-never-buy.json");
    const prev = process.env.STOCKX_NEVER_BUY_FILE;
    process.env.STOCKX_NEVER_BUY_FILE = file;
    try {
      const line = { title: "Nike Air Force 1 Low Panda", sku: "DD1391-100-42" };
      expect(isNeverBuyStockx(line).blocked).toBe(false); // no file yet
      fs.writeFileSync(file, JSON.stringify([{ token: "DD1391-100", label: "panda_stock" }]));
      expect(isNeverBuyStockx(line)).toEqual({ blocked: true, label: "panda_stock" });
      fs.writeFileSync(file, "[]");
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // force a new mtime
      expect(isNeverBuyStockx(line).blocked).toBe(false);
    } finally {
      if (prev == null) delete process.env.STOCKX_NEVER_BUY_FILE;
      else process.env.STOCKX_NEVER_BUY_FILE = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
