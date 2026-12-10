import { afterEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.fn();
const executeRawUnsafe = vi.fn();
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRaw(...args),
    $executeRawUnsafe: (...args: unknown[]) => executeRawUnsafe(...args),
  },
}));

import {
  DELIST_SCOPE_MAX_KEYS,
  GALAXUS_LISTING_STOCK_HEARTBEAT_MINUTES_DEFAULT,
  galaxusListingStockHeartbeatMinutes,
  loadGalaxusDelistZeroEligibleKeys,
  shouldEmitGalaxusDelistZero,
  syncGalaxusListingStockFromCsv,
} from "@/galaxus/exports/galaxusWasLiveKeys";

describe("shouldEmitGalaxusDelistZero", () => {
  it("emits zero only for eligible delist keys", () => {
    const eligible = new Set(["STX_NEED_ZERO"]);
    expect(shouldEmitGalaxusDelistZero("STX_NEED_ZERO", eligible)).toBe(true);
    expect(shouldEmitGalaxusDelistZero("STX_ALREADY_ZEROED", eligible)).toBe(false);
  });

  it("fails open when eligible set missing (load error)", () => {
    expect(shouldEmitGalaxusDelistZero("STX_ANY", null)).toBe(true);
  });

  it("rejects empty keys", () => {
    expect(shouldEmitGalaxusDelistZero("", new Set(["STX_1"]))).toBe(false);
    expect(shouldEmitGalaxusDelistZero(null, null)).toBe(false);
  });
});

function sqlText(strings: TemplateStringsArray): string {
  return strings.join("?");
}

describe("loadGalaxusDelistZeroEligibleKeys", () => {
  it("returns live keys that are not already zeroed in the stock snapshot", async () => {
    queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = sqlText(strings);
      if (sql.includes('FROM "ChannelListingState"')) {
        return [{ providerKey: "A" }, { providerKey: "B" }, { providerKey: " C " }, { providerKey: "D" }];
      }
      if (sql.includes('FROM "GalaxusFeedStockSnapshot"')) {
        return [{ providerKey: "B" }, { providerKey: "Z" }];
      }
      throw new Error(`unexpected sql: ${sql}`);
    });

    const keys = await loadGalaxusDelistZeroEligibleKeys();
    expect(Array.from(keys).sort()).toEqual(["A", "C", "D"]);
  });

  it("scoped lookup: same per-key answer as the full load, bound to the given keys", async () => {
    const seen: Array<{ sql: string; values: unknown[] }> = [];
    queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlText(strings);
      seen.push({ sql, values });
      if (sql.includes('FROM "ChannelListingState"')) {
        // CLS live: A (not zeroed), B (already zeroed in snapshot)
        return [{ providerKey: "A" }, { providerKey: "B" }];
      }
      if (sql.includes('FROM "GalaxusFeedStockSnapshot"')) return [{ providerKey: "B" }];
      throw new Error(`unexpected sql: ${sql}`);
    });

    const set = await loadGalaxusDelistZeroEligibleKeys([" A ", "B", "C", "A", ""]);
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.sql).toMatch(/ANY\(\?::text\[\]\)/);
      expect(call.sql).not.toMatch(/JOIN/i);
      expect(call.values[0]).toEqual(["A", "B", "C"]);
    }
    expect(set.has("A")).toBe(true); // live, not zeroed → emit zero
    expect(set.has("B")).toBe(false); // already zeroed → skip
    expect(set.has("C")).toBe(false); // in scope, not live in CLS → skip (same as full load)
    expect(set.has("OUT_OF_SCOPE")).toBe(true); // outside scope → fail open (emit zero)
    expect(shouldEmitGalaxusDelistZero("OUT_OF_SCOPE", set)).toBe(true);
    expect(shouldEmitGalaxusDelistZero("B", set)).toBe(false);
  });

  it("scope larger than the cap falls back to the two full scans", async () => {
    const statements: string[] = [];
    queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      statements.push(sqlText(strings));
      return [];
    });
    const many = Array.from({ length: DELIST_SCOPE_MAX_KEYS + 1 }, (_, i) => `K${i}`);
    await loadGalaxusDelistZeroEligibleKeys(many);
    expect(statements).toHaveLength(2);
    for (const sql of statements) expect(sql).not.toMatch(/ANY\(/);
  });

  it("empty / null scope keeps the full-scan behaviour", async () => {
    const statements: string[] = [];
    queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      statements.push(sqlText(strings));
      return [];
    });
    await loadGalaxusDelistZeroEligibleKeys(null);
    await loadGalaxusDelistZeroEligibleKeys([]);
    expect(statements).toHaveLength(4);
    for (const sql of statements) expect(sql).not.toMatch(/ANY\(/);
  });

  it("never joins the two tables in one statement (planner nested-loop regression)", async () => {
    const statements: string[] = [];
    queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      statements.push(sqlText(strings));
      return [];
    });
    await loadGalaxusDelistZeroEligibleKeys();
    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).not.toMatch(/JOIN/i);
    }
  });
});

describe("syncGalaxusListingStockFromCsv (write only what changes)", () => {
  afterEach(() => {
    executeRawUnsafe.mockReset();
    delete process.env.GALAXUS_CLS_STOCK_HEARTBEAT_MINUTES;
  });

  const csv = ['ProviderKey,QuantityOnStock', '"STX_1",3', "STX_2,0", "STX_3,-4"].join("\n");

  it("skips rows whose stock, status and soldOutAt would not change", async () => {
    executeRawUnsafe.mockResolvedValue(1);
    const res = await syncGalaxusListingStockFromCsv(csv);

    expect(res).toEqual({ parsed: 3, updated: 1 });
    expect(executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, now, keys, qtys, heartbeat] = executeRawUnsafe.mock.calls[0];
    expect(now).toBeInstanceOf(Date);
    expect(keys).toEqual(["STX_1", "STX_2", "STX_3"]);
    expect(qtys).toEqual([3, 0, 0]);
    expect(heartbeat).toBe(GALAXUS_LISTING_STOCK_HEARTBEAT_MINUTES_DEFAULT);

    // Same assignments as before…
    expect(sql).toContain('"lastPushedStock" = v.qty');
    expect(sql).toContain(`"status" = CASE WHEN v.qty <= 0 THEN 'SOLD_OUT' ELSE 'ACTIVE' END`);
    expect(sql).toContain('COALESCE(c."soldOutAt", $1::timestamp)');
    // …but only for rows where one of them differs, or the timestamp is due for a refresh.
    expect(sql).toContain('c."lastPushedStock" IS DISTINCT FROM v.qty');
    expect(sql).toContain(
      `c."status" IS DISTINCT FROM (CASE WHEN v.qty <= 0 THEN 'SOLD_OUT' ELSE 'ACTIVE' END)`
    );
    expect(sql).toContain('(v.qty <= 0 AND c."soldOutAt" IS NULL)');
    expect(sql).toContain('(v.qty > 0 AND c."soldOutAt" IS NOT NULL)');
    expect(sql).toContain('c."lastSyncedAt" IS NULL');
    expect(sql).toContain(`c."lastSyncedAt" <= $1::timestamp - ($4::int * INTERVAL '1 minute')`);
  });

  it("heartbeat is configurable; 0 restores rewrite-every-row", () => {
    expect(galaxusListingStockHeartbeatMinutes()).toBe(GALAXUS_LISTING_STOCK_HEARTBEAT_MINUTES_DEFAULT);
    process.env.GALAXUS_CLS_STOCK_HEARTBEAT_MINUTES = "0";
    expect(galaxusListingStockHeartbeatMinutes()).toBe(0);
    process.env.GALAXUS_CLS_STOCK_HEARTBEAT_MINUTES = "720";
    expect(galaxusListingStockHeartbeatMinutes()).toBe(720);
    process.env.GALAXUS_CLS_STOCK_HEARTBEAT_MINUTES = "nope";
    expect(galaxusListingStockHeartbeatMinutes()).toBe(GALAXUS_LISTING_STOCK_HEARTBEAT_MINUTES_DEFAULT);
  });

  it("does nothing for an empty or header-only csv", async () => {
    expect(await syncGalaxusListingStockFromCsv("")).toEqual({ parsed: 0, updated: 0 });
    expect(await syncGalaxusListingStockFromCsv("ProviderKey,QuantityOnStock")).toEqual({
      parsed: 0,
      updated: 0,
    });
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });
});
