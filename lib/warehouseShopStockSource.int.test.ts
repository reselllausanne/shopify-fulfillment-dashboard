import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * The shop stock reader on the path production takes: the application's own connection (same database as the
 * warehouse, WAREHOUSE_MARKET_DATABASE_URL unset). Runs on the throw-away warehouse test database only.
 */
const TEST_URL = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
const HAS_DB = /@(127\.0\.0\.1|localhost)[:/]/.test(TEST_URL);
const db = HAS_DB ? new PrismaClient({ datasources: { db: { url: TEST_URL } } }) : null;

vi.mock("@/app/lib/prisma", () => ({ prisma: db }));

const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");

describe.skipIf(!HAS_DB)("shop stock reader — same database as the warehouse", () => {
  // The database is shared with the other suites: every row here carries this run's own location name.
  const location = `Lieu test ${randomUUID().slice(0, 8)}`;
  const locationId = `loc-${randomUUID()}`;
  const known = `4${digits(12)}`;
  const padded = `0${digits(11)}`;
  const mirror = (gtin: string | null, sku: string, available: number, sourceType = "physical") =>
    db!.$executeRaw`INSERT INTO "ShopifyVariantLocationStock" ("id","shopifyVariantId","inventoryItemId","sku","gtin","locationId","locationName","sourceType","priority","available","lastSeenAt","updatedAt")
      VALUES (${randomUUID()}, ${`gid://shopify/ProductVariant/${digits(12)}`}, ${`gid://shopify/InventoryItem/${digits(12)}`}, ${sku}, ${gtin}, ${locationId}, ${location}, ${sourceType}, 1, ${available}, now(), now())`;

  afterAll(async () => {
    delete process.env.WAREHOUSE_MARKET_DATABASE_URL;
    if (!db) return;
    await db.$executeRaw`DELETE FROM "ShopifyVariantLocationStock" WHERE "locationId" = ${locationId}`;
    await db.$executeRaw`DELETE FROM "SupplierVariant" WHERE "gtin" IN (${known}, ${`00${padded.slice(1)}`})`;
    await db.$disconnect();
  });

  it("hands over the physical lines in stock, with a name when the catalogue knows the barcode", async () => {
    delete process.env.WAREHOUSE_MARKET_DATABASE_URL;
    await mirror(known, "SKU-CONNU", 2);
    await mirror(padded, "SKU-ZEROS", 1);
    await mirror(null, "SKU-SANS-CODE", 3);
    await mirror(`4${digits(12)}`, "SKU-VIDE", 0);
    await mirror(`4${digits(12)}`, "SKU-EN-LIGNE", 7, "online");
    await db!.$executeRaw`INSERT INTO "SupplierVariant" ("id","supplierVariantId","supplierSku","gtin","price","stock","supplierProductName","sizeRaw","updatedAt")
      VALUES (${randomUUID()}, ${`stx_${randomUUID()}`}, ${`SKU-${randomUUID().slice(0, 8)}`}, ${known}, 100, 1, 'Modèle connu', 'EU 42', now())`;
    // The catalogue stores this one with another padding than the shop.
    await db!.$executeRaw`INSERT INTO "SupplierVariant" ("id","supplierVariantId","supplierSku","gtin","price","stock","supplierProductName","sizeRaw","updatedAt")
      VALUES (${randomUUID()}, ${`stx_${randomUUID()}`}, ${`SKU-${randomUUID().slice(0, 8)}`}, ${`00${padded.slice(1)}`}, 100, 1, 'Modèle à zéros', 'EU 40', now())`;

    const { shopStockSource } = await import("./warehouseShopStockSource");
    const snapshot = await shopStockSource();
    expect(snapshot.seenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const mine = snapshot.lines.filter((l) => l.locationName === location);
    expect(mine.map((l) => l.sku).sort()).toEqual(["SKU-CONNU", "SKU-SANS-CODE", "SKU-ZEROS"]);
    expect(mine.find((l) => l.sku === "SKU-CONNU")).toEqual({ gtin: known, sku: "SKU-CONNU", name: "Modèle connu", sizeLabel: "EU 42", locationName: location, available: 2 });
    expect(mine.find((l) => l.sku === "SKU-ZEROS")).toMatchObject({ gtin: padded, name: "Modèle à zéros", sizeLabel: "EU 40", available: 1 });
    expect(mine.find((l) => l.sku === "SKU-SANS-CODE")).toMatchObject({ gtin: null, name: null, available: 3 });
    expect(snapshot.lines.every((l) => typeof l.available === "number" && l.available > 0)).toBe(true);
  });
});
