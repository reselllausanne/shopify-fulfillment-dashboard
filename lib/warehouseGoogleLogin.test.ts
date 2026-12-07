import { describe, expect, it } from "vitest";
import { googleClientFromEnv, safeWarehouseNext } from "./warehouseGoogleLogin";

describe("warehouse Google login", () => {
  it("keeps the return path inside the warehouse", () => {
    expect(safeWarehouseNext("/warehouse/stock")).toBe("/warehouse/stock");
    expect(safeWarehouseNext("/warehouse/login?next=/warehouse")).toBe("/warehouse/login?next=/warehouse");
    expect(safeWarehouseNext("https://evil.example")).toBe("/warehouse");
    expect(safeWarehouseNext("//evil.example")).toBe("/warehouse");
    expect(safeWarehouseNext("/partners")).toBe("/warehouse");
    expect(safeWarehouseNext(null)).toBe("/warehouse");
  });

  it("reads the dedicated client, then the existing Cloud client", () => {
    expect(googleClientFromEnv({})).toBeNull();
    expect(googleClientFromEnv({ GOOGLE_ADS_CLIENT_ID: "id", GOOGLE_ADS_CLIENT_SECRET: "sec" })).toEqual({ clientId: "id", clientSecret: "sec" });
    expect(googleClientFromEnv({ WAREHOUSE_GOOGLE_CLIENT_ID: "w", WAREHOUSE_GOOGLE_CLIENT_SECRET: "s", GOOGLE_ADS_CLIENT_ID: "id", GOOGLE_ADS_CLIENT_SECRET: "sec" })).toEqual({
      clientId: "w",
      clientSecret: "s",
    });
  });
});
