import { beforeEach, describe, expect, it, vi } from "vitest";

const key = (prefix: string, n: number) => `${prefix}${String(n).padStart(7, "0")}`;
const A = "AAAAAAAAAA";
const B = "BBBBBBBBBB";
const row = (providerKey: string) => ({ ProviderKey: providerKey, QuantityOnStock: "1" });

const rebuiltAt = new Date();
const findMany = vi.fn();
const count = vi.fn();
const queryRawUnsafe = vi.fn();
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusFeedSnapshotMeta: {
      findUnique: async () => ({
        rebuiltAt,
        stockRowCount: 3,
        offerRowCount: 3,
        stockHeadersJson: ["ProviderKey", "QuantityOnStock"],
      }),
    },
    galaxusFeedStockSnapshot: {
      findMany: (args: unknown) => findMany(args),
      count: () => count(),
    },
    $queryRawUnsafe: (...args: unknown[]) => queryRawUnsafe(...args),
  },
}));

let cacheRows = new Map<string, Record<string, string>>();
const writeCache = vi.fn(async (..._args: unknown[]) => undefined);
const clearCache = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("@/galaxus/exports/feedSnapshotLocalCache", () => ({
  readSnapshotLocalCache: async () => ({
    rebuiltAt: rebuiltAt.toISOString(),
    maxUpdatedAtMs: rebuiltAt.getTime(),
    rows: cacheRows,
  }),
  writeSnapshotLocalCache: (...args: unknown[]) => writeCache(...args),
  clearSnapshotLocalCache: (...args: unknown[]) => clearCache(...args),
}));

import { tryExportCsvFromSnapshot } from "@/galaxus/exports/feedSnapshot";

/** DB content per call kind: incremental pull is empty, `in` fetch and full pull serve `db`. */
function serveDb(db: string[]) {
  findMany.mockImplementation(async (args: any) => {
    if (args?.where?.updatedAt) return [];
    const wanted: string[] | undefined = args?.where?.providerKey?.in;
    return db
      .filter((k) => !wanted || wanted.includes(k))
      .map((k) => ({ providerKey: k, rowJson: row(k), updatedAt: rebuiltAt }));
  });
}
const fullPulls = () => findMany.mock.calls.filter(([args]) => !args?.where).length;

beforeEach(() => {
  findMany.mockReset();
  count.mockReset();
  queryRawUnsafe.mockReset();
  writeCache.mockClear();
  clearCache.mockClear();
  process.env.GALAXUS_FEED_SNAPSHOT_ALWAYS = "1";
  cacheRows = new Map([key(A, 0), key(A, 1), key(B, 0)].map((k) => [k, row(k)]));
});

describe("loadSnapshotCsv count mismatch", () => {
  it("a row the cache never saw is fetched by key — no full reload", async () => {
    serveDb([key(A, 0), key(A, 1), key(A, 2), key(B, 0)]);
    count.mockResolvedValue(4);
    queryRawUnsafe.mockResolvedValueOnce([{ b: A, c: 3 }, { b: B, c: 1 }]);
    queryRawUnsafe.mockResolvedValueOnce([key(A, 0), key(A, 1), key(A, 2)].map((k) => ({ providerKey: k })));

    const out = await tryExportCsvFromSnapshot({ scope: "stock" });
    expect(out?.count).toBe(4);
    expect(out?.csv).toContain(key(A, 2));
    expect(fullPulls()).toBe(0);
    expect(clearCache).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { providerKey: { in: [key(A, 2)] } } })
    );
    expect(writeCache).toHaveBeenCalledTimes(1);
  });

  it("a patch landing after count() does not force a full reload", async () => {
    // count() saw 2 rows (A1 deleted); by the time buckets are read, B1 was inserted too.
    serveDb([key(A, 0), key(B, 0), key(B, 1)]);
    count.mockResolvedValue(2);
    queryRawUnsafe.mockResolvedValueOnce([{ b: A, c: 1 }, { b: B, c: 2 }]);
    queryRawUnsafe.mockResolvedValueOnce([key(A, 0), key(B, 0), key(B, 1)].map((k) => ({ providerKey: k })));

    const out = await tryExportCsvFromSnapshot({ scope: "stock" });
    expect(out?.count).toBe(3);
    expect(out?.csv).not.toContain(key(A, 1));
    expect(out?.csv).toContain(key(B, 1));
    expect(fullPulls()).toBe(0);
  });

  it("a missing key deleted before it could be fetched is not drift", async () => {
    serveDb([key(A, 0), key(A, 1), key(B, 0)]); // A2 already gone again
    count.mockResolvedValue(4);
    queryRawUnsafe.mockResolvedValueOnce([{ b: A, c: 3 }, { b: B, c: 1 }]);
    queryRawUnsafe.mockResolvedValueOnce([key(A, 0), key(A, 1), key(A, 2)].map((k) => ({ providerKey: k })));

    const out = await tryExportCsvFromSnapshot({ scope: "stock" });
    expect(out?.count).toBe(3);
    expect(fullPulls()).toBe(0);
  });

  it("row count follows the key pull when a row vanishes after the bucket counts", async () => {
    // Bucket counts say A has 3 rows but the key pull returns only the 2 cached ones.
    serveDb([key(A, 0), key(A, 1), key(A, 2), key(B, 0)]);
    count.mockResolvedValue(4);
    queryRawUnsafe.mockResolvedValueOnce([{ b: A, c: 3 }, { b: B, c: 1 }]);
    queryRawUnsafe.mockResolvedValueOnce([key(A, 0), key(A, 1)].map((k) => ({ providerKey: k })));

    const out = await tryExportCsvFromSnapshot({ scope: "stock" });
    // dbRowCount follows the key pull (3), the cache has 3: consistent, nothing to reload.
    expect(out?.count).toBe(3);
    expect(fullPulls()).toBe(0);
  });

  it("missing-row fetch failure → full reload (fail-safe kept)", async () => {
    const db = [key(A, 0), key(A, 1), key(A, 2), key(B, 0)];
    findMany.mockImplementation(async (args: any) => {
      if (args?.where?.updatedAt) return [];
      if (args?.where?.providerKey?.in) throw new Error("boom");
      return db.map((k) => ({ providerKey: k, rowJson: row(k), updatedAt: rebuiltAt }));
    });
    count.mockResolvedValue(4);
    queryRawUnsafe.mockResolvedValueOnce([{ b: A, c: 3 }, { b: B, c: 1 }]);
    queryRawUnsafe.mockResolvedValueOnce(db.slice(0, 3).map((k) => ({ providerKey: k })));

    const out = await tryExportCsvFromSnapshot({ scope: "stock" });
    expect(out?.count).toBe(4);
    expect(fullPulls()).toBe(1);
    expect(clearCache).toHaveBeenCalledTimes(1);
  });
});
