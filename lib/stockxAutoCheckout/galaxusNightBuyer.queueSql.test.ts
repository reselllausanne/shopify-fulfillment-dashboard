import { describe, expect, it } from "vitest";
import { queueSqlFor } from "./galaxusNightBuyer";

describe("queueSqlFor", () => {
  it("defaults to direct delivery only", () => {
    const sql = queueSqlFor({ includeWarehouse: false });
    expect(sql).toContain(`o."deliveryType" IN ('direct_delivery')`);
    expect(sql).not.toContain("warehouse_delivery");
    expect(sql).not.toContain("__DELIVERY_TYPES__");
  });

  it("adds warehouse orders to the general queue behind the flag", () => {
    const sql = queueSqlFor({ includeWarehouse: true });
    expect(sql).toContain(`o."deliveryType" IN ('direct_delivery', 'warehouse_delivery')`);
    expect(sql).toContain(`o."deliveryType" AS "deliveryType"`);
  });
});
