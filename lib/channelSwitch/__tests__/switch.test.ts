import { describe, expect, it, vi } from "vitest";
import { zeroBlockedRows } from "@/galaxus/exports/channelBlock";
import { loadBlockedKeys } from "../blocks";
import { ChannelSwitchError, setChannel } from "../service";
import { tellGalaxus } from "../tellGalaxus";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

/** One product of the shelf (barcode 196000000001, page P1, StockX product K1 with a second size), the blocks in an array. */
function world(over: { status?: string; title?: string; table?: boolean } = {}) {
  const blocks: any[] = [];
  const page = { id: "P1", title: over.title ?? "Nike Dunk Low Panda", vendor: "Nike", productType: "Sneakers", status: over.status ?? "ACTIVE", url: "https://shop/p" as string | null };
  const q: any = async (sql: string, params: any[] = []) => {
    if (sql.includes("to_regclass")) return [{ ok: over.table === false ? null : "x" }];
    if (sql.includes('FROM "ProductChannelBlock" WHERE')) return blocks.filter((b) => b.inForce || !b.told);
    if (sql.includes('FROM "WarehouseUnit" u')) return [{ itemId: "i1", gtin: "0196000000001", aliases: ["196000000001"], name: "Nike Dunk Low Panda", styleCode: "DD1391-100", imageUrl: null, owner: "NER", why: null, pairs: 2 }];
    if (sql.includes('LEFT JOIN "WarehouseShopifyCreation"')) return [{ gtinKey: "196000000001", productId: "P1", detail: null }];
    if (sql.includes('UNION SELECT v."gtin"')) return [{ gtin: "0196000000001", ean: null, id: "K1" }];
    if (sql.includes('WHERE v."productId" = ANY')) return [{ id: "K1", gtin: "0196000000001", ean: null }, { id: "K1", gtin: "0196000000002", ean: null }];
    if (sql.includes('FROM "KickDBProduct" p')) return [{ id: "K1", name: "Nike Dunk Low Panda", styleId: "DD1391-100", imageUrl: null, pageId: "P1" }];
    return [];
  };
  const exec: any = async (sql: string, p: any[]) => {
    if (sql.includes("INSERT INTO")) blocks.push({ id: p[0], channel: p[1], name: p[2], gtinKeys: p[3], kickdbProductIds: p[4], shopifyProductIds: p[5], createdBy: p[6], lastError: null, createdAt: "2026-12-28T21:00:00Z", inForce: true, told: p[7] });
    else for (const b of blocks) if (p[0].includes(b.id)) Object.assign(b, { inForce: false, told: b.channel !== "GALAXUS" });
  };
  const setStatus = vi.fn(async (_id: string, status: string) => {
    page.status = status;
    page.url = status === "ACTIVE" ? "https://shop/p" : null;
  });
  const deps = { q, exec, shop: { readPages: async (ids: string[]) => (ids.includes("P1") ? [{ ...page }] : []), setStatus } };
  const set = (channel: any, on: boolean, key = "G:196000000001") => setChannel(deps, { key, channel, on, actor: "admin" });
  return { blocks, page, setStatus, set };
}

describe("taking a product off a channel", () => {
  it("Galaxus: every barcode of the product, the sizes we do not hold too, and the channel still has to be told", async () => {
    const w = world();
    expect((await w.set("GALAXUS", false)).channels.GALAXUS).toMatchObject({ state: "MOVING", allowed: false });
    expect(w.blocks).toMatchObject([{ channel: "GALAXUS", gtinKeys: ["196000000001", "196000000002"], kickdbProductIds: ["K1"], told: false }]);
    expect(w.setStatus).not.toHaveBeenCalled();
    // Asked twice: one line.
    await w.set("GALAXUS", false);
    expect(w.blocks).toHaveLength(1);
    expect((await w.set("GALAXUS", true)).channels.GALAXUS).toMatchObject({ state: "MOVING", allowed: true });
    expect(w.blocks[0]).toMatchObject({ inForce: false, told: false });
  });

  it("the site: the page goes to draft at once and comes back; the other channels do not move", async () => {
    const w = world();
    const off = await w.set("SHOPIFY", false);
    expect(off.channels.SHOPIFY).toMatchObject({ state: "OFF", allowed: false });
    expect(off.channels.GALAXUS.allowed).toBe(true);
    expect(w.page.status).toBe("DRAFT");
    expect(w.blocks[0]).toMatchObject({ channel: "SHOPIFY", shopifyProductIds: ["P1"] });
    expect((await w.set("SHOPIFY", true)).channels.SHOPIFY).toMatchObject({ state: "ON", allowed: true });
    expect(w.page.status).toBe("ACTIVE");
    expect(w.blocks[0].inForce).toBe(false);
  });

  it("a page put to draft by someone else comes back too; one the site does not sell is refused with the reason", async () => {
    const w = world({ status: "DRAFT" });
    expect((await w.set("SHOPIFY", true)).channels.SHOPIFY.state).toBe("ON");
    const cable = world({ status: "DRAFT", title: "Câble USB 5 m" });
    cable.page.productType = "";
    await expect(cable.set("SHOPIFY", true)).rejects.toThrow(/mode et objets de collection/);
    expect(cable.setStatus).not.toHaveBeenCalled();
  });

  it("says so instead of pretending: Shopify refuses, unknown product, table missing", async () => {
    const w = world();
    w.setStatus.mockRejectedValueOnce(new Error("Shopify : throttled"));
    await expect(w.set("SHOPIFY", false)).rejects.toThrow(/throttled/);
    expect(w.blocks).toEqual([]);
    await expect(w.set("GALAXUS", false, "G:999")).rejects.toThrow(ChannelSwitchError);
    await expect(world({ table: false }).set("GALAXUS", false)).rejects.toThrow(/rien n'a été changé/);
  });
});

describe("telling Galaxus", () => {
  it("sends the lines of all barcodes, marks what it sent, keeps the error when it failed", async () => {
    const saved: any[] = [];
    const q: any = async (sql: string) => (sql.includes("to_regclass") ? [{ ok: "x" }] : sql.includes('"ProductChannelBlock" b') ? [{ id: "b1", ended: false, keys: ["196000000001"] }] : [{ gtin: "0196000000001", providerKey: "STX_1" }, { gtin: "196000000001", providerKey: "NER_1" }]);
    const exec: any = async (sql: string, p: any[]) => void saved.push([sql.includes("jsonb_to_recordset") ? "told" : "failed", ...p]);
    const push = vi.fn(async (_keys: string[]): Promise<unknown> => undefined);
    expect(await tellGalaxus({ q, exec, push })).toEqual({ products: 1, providerKeys: 2 });
    expect(push).toHaveBeenCalledWith(["NER_1", "STX_1"]);
    push.mockRejectedValueOnce(new Error("file pleine"));
    expect((await tellGalaxus({ q, exec, push })).error).toBe("file pleine");
    expect(saved).toEqual([["told", JSON.stringify([{ id: "b1", ended: false }])], ["failed", ["b1"], "file pleine"]]);
  });

  it("in the export, whatever offer won, a blocked barcode goes out at 0; the line stays", () => {
    const rows = [{ ProviderKey: "STX_0196000000001", QuantityOnStock: "3" }, { ProviderKey: "NER_ABC", QuantityOnStock: "1" }, { ProviderKey: "STX_0196000000009", QuantityOnStock: "2" }, { ProviderKey: "WHS_196000000002", QuantityOnStock: "0" }];
    const r = zeroBlockedRows({ rows, blocked: new Set(["196000000001", "196000000002"]), gtinOfKey: (k) => (k === "NER_ABC" ? "196000000001" : null), zero: (k) => ({ ProviderKey: k, QuantityOnStock: "0" }) });
    expect(r.zeroed).toEqual(["STX_0196000000001", "NER_ABC"]);
    expect(r.rows.map((x) => x.QuantityOnStock)).toEqual(["0", "0", "2", "0"]);
    expect(zeroBlockedRows({ rows, blocked: new Set(), gtinOfKey: () => null, zero: () => rows[0] }).rows).toBe(rows);
  });

  it("before the migration nothing is blocked", async () => {
    expect(await loadBlockedKeys((async () => [{ ok: null }]) as any, "GALAXUS")).toEqual(new Set());
  });
});
