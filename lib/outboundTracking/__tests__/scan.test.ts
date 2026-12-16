import { beforeEach, describe, expect, it, vi } from "vitest";

/** The pass with the database mocked: what is asked, what opens a return file and a task, what a failure does. */

const db = vi.hoisted(() => {
  const rows: any[] = [];
  return {
    rows,
    prisma: {
      outboundParcelTracking: {
        findMany: vi.fn(async (args: any) => {
          if (args?.where?.key?.in) return rows.filter((r) => args.where.key.in.includes(r.key)).map((r) => ({ key: r.key }));
          return rows.filter((r) => !r.stoppedAt);
        }),
        createMany: vi.fn(async (args: any) => {
          for (const d of args.data) rows.push({ id: `id-${d.key}`, status: null, lastEventAt: null, checkedAt: null, stoppedAt: null, returnFileId: null, savTaskId: null, ...d });
          return { count: args.data.length };
        }),
        update: vi.fn(async (args: any) => {
          const r = rows.find((x) => x.id === args.where.id);
          Object.assign(r, args.data, { checks: (r.checks ?? 0) + (args.data.checks?.increment ?? 0) });
          return r;
        }),
      },
    },
  };
});
vi.mock("@/app/lib/prisma", () => ({ prisma: db.prisma }));

import { runOutboundTrackingScan } from "../run";

const now = new Date("2026-12-16T18:00:00Z");
const parcel = (key: string, channel = "SHOPIFY") => ({
  key,
  channel: channel as any,
  orderName: channel === "SHOPIFY" ? "#8101" : "G-1",
  orderRef: channel === "SHOPIFY" ? "#8101" : "G-1",
  trackingNumber: key,
  trackingUrl: "https://post/" + key,
  carrier: "Poste suisse",
  shippedAt: new Date(now.getTime() - 4 * 86_400_000),
  mailpieceIds: [key],
});

beforeEach(() => {
  db.rows.length = 0;
  vi.clearAllMocks();
});

describe("runOutboundTrackingScan", () => {
  it("writes new parcels, asks Swiss Post in one call, opens a return file and a task once for a parcel coming back", async () => {
    const onReturned = vi.fn(async () => ({ returnFileId: "mr-1", fileCreated: true, savTaskId: "task-1", taskCreated: true }));
    const fetchStatuses = vi.fn(async (ids: string[]) => ({
      ok: true,
      status: 206,
      data: {
        mailpieces: [
          { mailpieceId: ids[0], status: { status: "DELIVERED", title: "Distribué" }, lastUpdateTimestamp: "2026-12-14T10:00:00Z" },
          { mailpieceId: ids[1], status: { status: "RETURNED", title: "Retour à l'expéditeur" }, lastUpdateTimestamp: "2026-12-15T08:00:00Z" },
        ],
      },
    }));
    const deps = { now, dryRun: false, listParcels: async () => ({ parcels: [parcel("991111111111111111"), parcel("992222222222222222", "GALAXUS_DIRECT"), parcel("993333333333333333")], warnings: [] }), fetchStatuses, onReturned };
    const s = await runOutboundTrackingScan(deps);
    expect(s.added).toBe(3);
    expect(fetchStatuses).toHaveBeenCalledTimes(1);
    expect(s.asked).toBe(3);
    expect(s.answered).toBe(2);
    expect(s.returned).toBe(1);
    expect(s.filesOpened).toBe(1);
    expect(s.tasksOpened).toBe(1);
    expect(onReturned).toHaveBeenCalledTimes(1);
    expect(onReturned.mock.calls[0][0]).toMatchObject({ key: "992222222222222222", channel: "GALAXUS_DIRECT" });
    const delivered = db.rows.find((r) => r.key === "991111111111111111");
    expect(delivered).toMatchObject({ status: "DELIVERED", stopReason: "DELIVERED", checks: 1 });
    const back = db.rows.find((r) => r.key === "992222222222222222");
    expect(back).toMatchObject({ status: "RETURNED", returnFileId: "mr-1", savTaskId: "task-1", stopReason: "RETURNED" });
    const unknown = db.rows.find((r) => r.key === "993333333333333333");
    expect(unknown).toMatchObject({ status: null, checks: 1, stoppedAt: null });

    // Next pass: the two final ones are not asked again, the unknown one is; nothing opens twice.
    const s2 = await runOutboundTrackingScan({ ...deps, fetchStatuses: vi.fn(async () => ({ ok: true, status: 200, data: { mailpieces: [] } })) });
    expect(s2.added).toBe(0);
    expect(s2.asked).toBe(1);
    expect(onReturned).toHaveBeenCalledTimes(1);
  });

  it("a failed carrier call stops the pass and writes nothing about those parcels", async () => {
    const s = await runOutboundTrackingScan({
      now,
      dryRun: false,
      listParcels: async () => ({ parcels: [parcel("991111111111111111")], warnings: [] }),
      fetchStatuses: async () => ({ ok: false, status: 429, data: null }),
      onReturned: vi.fn(),
    });
    expect(s.stoppedEarly).toBe("La Poste répond 429");
    expect(s.asked).toBe(0);
    expect(db.rows[0]).toMatchObject({ status: null, checkedAt: null, stoppedAt: null });
    expect(db.prisma.outboundParcelTracking.update).not.toHaveBeenCalled();
  });

  it("dry run asks but writes nothing", async () => {
    const onReturned = vi.fn();
    const s = await runOutboundTrackingScan({
      now,
      dryRun: true,
      listParcels: async () => ({ parcels: [parcel("991111111111111111")], warnings: [] }),
      fetchStatuses: async () => ({ ok: true, status: 200, data: { mailpieces: [{ mailpieceId: "991111111111111111", status: { status: "RETURNED" }, lastUpdateTimestamp: "2026-12-15T08:00:00Z" }] } }),
      onReturned,
    });
    expect(s.added).toBe(0);
    expect(db.rows.length).toBe(0);
    expect(onReturned).not.toHaveBeenCalled();
  });
});
