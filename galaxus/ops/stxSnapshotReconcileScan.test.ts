import { beforeEach, describe, expect, it, vi } from "vitest";

type CapturedSql = { text: string; values: unknown[] };
const captured: CapturedSql[] = [];
let nextRows: Array<Array<{ providerKey: string }>> = [];
let failNext = false;

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRawUnsafe: async () => 0,
        $queryRaw: async (sql: CapturedSql) => {
          if (failNext) throw new Error("statement timeout");
          captured.push({ text: sql.text, values: sql.values });
          return nextRows.shift() ?? [];
        },
      }),
  },
}));
const patch = vi.fn(async (p: { providerKeys: string[] }) => ({ patched: p.providerKeys.length }));
vi.mock("@/galaxus/exports/feedSnapshot", () => ({
  patchFeedSnapshotsForProviderKeys: (p: { providerKeys: string[] }) => patch(p),
}));
vi.mock("@/galaxus/ops/feedPipelineCore", () => ({ startFeedPushAsync: vi.fn(async () => ({ ok: true })) }));

import {
  findStaleStxOfferKeys,
  findStaleStxStockKeys,
  resetStxReconcileScanState,
  runStxSnapshotReconcile,
  type StxReconcileConfig,
} from "@/galaxus/ops/stxSnapshotReconcile";

const cfg: StxReconcileConfig = {
  maxKeys: 3,
  relTolerance: 0.02,
  absToleranceChf: 0.5,
  chunkSize: 200,
  queryTimeoutSec: 240,
  fullEveryMs: 24 * 60 * 60_000,
  incrementalOverlapMs: 30 * 60_000,
};
const SCOPED = /= ANY\(ARRAY\(/;

beforeEach(() => {
  captured.length = 0;
  nextRows = [];
  failNext = false;
  patch.mockClear();
  resetStxReconcileScanState();
});

describe("stale STX key queries", () => {
  it("full pass: no candidate restriction", async () => {
    await findStaleStxOfferKeys(cfg);
    await findStaleStxStockKeys(cfg);
    expect(captured).toHaveLength(2);
    for (const q of captured) expect(q.text).not.toMatch(SCOPED);
  });

  it("incremental: same predicate, restricted to changed rows + carried keys", async () => {
    const since = new Date("2026-12-10T10:00:00Z");
    await findStaleStxOfferKeys(cfg);
    await findStaleStxOfferKeys(cfg, { since, carry: ["STX_1"] });
    const [full, scoped] = captured;
    expect(scoped.text).toMatch(SCOPED);
    // Everything outside the added clause is byte-identical to the full query.
    const start = scoped.text.indexOf('AND s."providerKey" = ANY(ARRAY(');
    const end = scoped.text.indexOf("))", scoped.text.indexOf("unnest(")) + 2;
    const strip = (t: string) => t.replace(/\$\d+/g, "$").replace(/\s+/g, " ");
    expect(strip(scoped.text.slice(0, start) + scoped.text.slice(end))).toBe(strip(full.text));
    expect(scoped.values).toContain(since);
    expect(scoped.values).toContainEqual(["STX_1"]);
    // offer check watches the three rows the mismatch depends on
    for (const table of ["SupplierVariant", "GalaxusFeedOfferSnapshot", "GalaxusFeedStockSnapshot"]) {
      expect(scoped.text.slice(start, end)).toContain(`"${table}"`);
    }
  });

  it("stock incremental drives from SupplierVariant rows written since the last run", async () => {
    await findStaleStxStockKeys(cfg, { since: new Date(0), carry: [] });
    expect(captured[0].text).toMatch(/"SupplierVariant" c\s+WHERE c\."updatedAt" > \$\d+::timestamp\s+AND c\.stock <= 0/);
  });
});

describe("runStxSnapshotReconcile scan mode", () => {
  const isScoped = () => captured.splice(0).map((q) => SCOPED.test(q.text));

  it("full on the first run, incremental afterwards, carrying the previous matches", async () => {
    nextRows = [[{ providerKey: "STX_A" }], [{ providerKey: "STX_B" }]];
    const first = await runStxSnapshotReconcile("http://x", cfg);
    expect(first.scan).toEqual({ offer: "full", stock: "full" });
    expect(isScoped()).toEqual([false, false]);

    const second = await runStxSnapshotReconcile("http://x", cfg);
    expect(second.scan).toEqual({ offer: "incremental", stock: "incremental" });
    const carried = captured.map((q) => q.values.find((v) => Array.isArray(v)));
    expect(carried).toContainEqual(["STX_A"]);
    expect(carried).toContainEqual(["STX_B"]);
    expect(isScoped()).toEqual([true, true]);
  });

  it("a batch-filling result forces the next run back to a full pass for that check", async () => {
    nextRows = [[{ providerKey: "a" }, { providerKey: "b" }, { providerKey: "c" }], []];
    await runStxSnapshotReconcile("http://x", cfg);
    captured.length = 0;
    const next = await runStxSnapshotReconcile("http://x", cfg);
    expect(Object.values(next.scan ?? {}).sort()).toEqual(["full", "incremental"]);
  });

  it("an error drops the state: next run is a full pass", async () => {
    await runStxSnapshotReconcile("http://x", cfg);
    failNext = true;
    await expect(runStxSnapshotReconcile("http://x", cfg)).rejects.toThrow();
    failNext = false;
    captured.length = 0;
    const next = await runStxSnapshotReconcile("http://x", cfg);
    expect(next.scan).toEqual({ offer: "full", stock: "full" });
  });

  it("fullEveryMs=0 keeps every run a full pass", async () => {
    await runStxSnapshotReconcile("http://x", { ...cfg, fullEveryMs: 0 });
    const next = await runStxSnapshotReconcile("http://x", { ...cfg, fullEveryMs: 0 });
    expect(next.scan).toEqual({ offer: "full", stock: "full" });
  });
});
