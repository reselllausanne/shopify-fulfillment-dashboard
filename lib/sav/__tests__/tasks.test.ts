import { describe, expect, it } from "vitest";
import { returnTaskTitle, savOrderName, stockWordFor } from "../tasks";

describe("the order as customer service knows it", () => {
  it("writes Shopify orders with their hash, keeps portal numbers as they are", () => {
    expect(savOrderName("SHOPIFY", "8101")).toBe("#8101");
    expect(savOrderName("SHOPIFY", "#8101")).toBe("#8101");
    expect(savOrderName("GALAXUS_DIRECT", "211307283")).toBe("211307283");
    expect(savOrderName("DECATHLON", "FR-123")).toBe("FR-123");
    expect(savOrderName("SHOPIFY", "")).toBeNull();
  });
});

describe("where the pair is, in words", () => {
  it("tells the warehouse states apart and names the pair that never had a stock record", () => {
    expect(stockWordFor({ seenBy: "WAREHOUSE", qcState: "PENDING", location: "RET-01" })).toBe("en stock (RET-01), contrôle à faire, sans droit de vente");
    expect(stockWordFor({ seenBy: "WAREHOUSE", qcState: "QUARANTINE", location: "QUA-01", note: "semelle usée" })).toBe("en quarantaine (QUA-01) : semelle usée");
    expect(stockWordFor({ seenBy: "WAREHOUSE", qcState: "PASSED", location: null })).toContain("contrôlée, en stock");
    expect(stockWordFor({ seenBy: "ORDERBOOK" })).toContain("pas de fiche en stock");
  });
});

describe("the task's one line", () => {
  it("names the pair and the order, and asks the question", () => {
    expect(returnTaskTitle({ seenBy: "WAREHOUSE", productName: "Nike Pegasus 41", sizeLabel: "40.5" }, "#8101")).toBe("Retour reçu : Nike Pegasus 41 (40.5), commande #8101. Rembourser ?");
    expect(returnTaskTitle({ seenBy: "WAREHOUSE", returnKind: "SHIPMENT_CANCELLED", labelCode: "THE-000123" }, "211307283")).toBe("Colis revenu : THE-000123, commande 211307283. Rembourser ?");
  });
});

describe("what the returns desk saw, in one line", () => {
  it("names the state, the box and the note", async () => {
    const { inspectionWords } = await import("../tasks");
    expect(inspectionWords({ condition: "ok", boxOk: true, note: null })).toBe("bon état, boîte d'origine ok");
    expect(inspectionWords({ condition: "worn", boxOk: false, note: "semelle sale" })).toBe("portée, boîte abîmée ou absente : semelle sale");
    expect(inspectionWords({ condition: "wrong_item", boxOk: null, note: null })).toBe("mauvais article (pas la paire vendue)");
  });

  it("tells where a pair without a label is after the desk's control", () => {
    expect(stockWordFor({ seenBy: "WAREHOUSE", inspection: { condition: "ok", boxOk: true, note: null } })).toContain("l'entrepôt la rentre en stock");
    expect(stockWordFor({ seenBy: "WAREHOUSE", inspection: { condition: "damaged", boxOk: false, note: "talon cassé" } })).toBe("mise de côté à l'entrepôt (abîmée, boîte abîmée ou absente : talon cassé)");
    // Once the pair has its label, the warehouse state speaks.
    expect(stockWordFor({ seenBy: "WAREHOUSE", qcState: "PASSED", location: "A1", warehouseUnitId: "u1", inspection: { condition: "ok", boxOk: true, note: null } })).toContain("contrôlée, en stock (A1)");
  });
});
