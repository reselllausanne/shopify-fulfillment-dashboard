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

  it("blocks Flash McQueen Crocs by GTIN or title, not other Crocs or Alexander McQueen", () => {
    expect(isNeverBuyStockx({ gtin: "191448538825" }).label).toBe("flash_mcqueen_crocs");
    expect(isNeverBuyStockx({ title: "Crocs Lightning McQueen (46, 47)" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Crocs Classic Clog Black" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Crocs Classic Lined Clog NFL Minnesota Vikings" }).blocked).toBe(
      false
    );
    expect(isNeverBuyStockx({ title: "Alexander McQueen Oversized White Black" }).blocked).toBe(false);
  });

  it("blocks Lowmel Sand 38, 39 and 40 by GTIN or title, not other colors or sizes", () => {
    expect(isNeverBuyStockx({ gtin: "196565724335" }).label).toBe("lowmel_sand_38_39");
    expect(isNeverBuyStockx({ gtin: "196565724373" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ gtin: "196565724380" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Lowmel Sand (Women's)", sku: "1144032-SAN-39" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "Ugg Lowmel Sand (Kids) EU 38" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Lowmel Sand (Women's)", sku: "1144032-SAN-40" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Lowmel Sand (Women's) EU 41" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Lowmel Black (Women's) EU 38" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Lowmel Meadow Sand Castle (Women's) EU 38" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Ugg Lowmel (40)" }).blocked).toBe(false);
  });

  it("blocks Classic Ultra Mini, not Platform, Dipper, or other UGG", () => {
    expect(isNeverBuyStockx({ title: "Ugg Classic Ultra Mini (38)" }).label).toBe("classic_ultra_mini");
    expect(isNeverBuyStockx({ sku: "1116109-CHE", title: "UGG Classic Ultra Mini Boot Chestnut (Women's)" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ sku: "1137391-BLK" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Ultra Classic Mini Chestnut (Women's)" }).blocked).toBe(true);
    expect(isNeverBuyStockx({ title: "UGG Classic Ultra Mini Platform Boot Chestnut" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Classic Mini Dipper (38)" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Classic Ultra Mini Platform (Kids)" }).blocked).toBe(false);
    expect(
      isNeverBuyStockx({ title: "Ugg Classic Ultra Mini (38)", gtin: "196565964670" }).blocked
    ).toBe(false);
    expect(isNeverBuyStockx({ title: "UGG Cityfunc Ultra Mini Boot Black (Women's)", sku: "1158193-BLK" }).blocked).toBe(false);
    expect(isNeverBuyStockx({ title: "Ugg Mini Bailey Bow II (38)" }).blocked).toBe(false);
  });

  it("feeds isClearlyNotStockxBuyable (even with a StockX-plausible title) and skips slug-missing", () => {
    const hit = isClearlyNotStockxBuyable({ title: `${TITLE} Jordan Dunk`, sku: "STX_198480965312" });
    expect(hit.notBuyable).toBe(true);
    expect(hit.label).toBe("nike_varsity_elite_backpack_hm9965");
    expect(isClearlyNotStockxBuyable({ title: TITLE, gtin: "198480965312" }).notBuyable).toBe(true);
    expect(classifySlugMissingOutcome({ title: TITLE, sku: "HM9965-010" })).toBe("skipped");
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
      const line = { title: "Nike Dunk Low Panda", sku: "DD1391-100-42" };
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
