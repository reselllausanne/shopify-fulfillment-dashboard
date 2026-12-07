import { expect, it, vi } from "vitest";

vi.mock("@/lib/scanInStockQueue", () => ({ listInStockShipQueue: vi.fn() }));

import { listInStockShipQueue } from "@/lib/scanInStockQueue";
import { GET } from "./route";

it("refreshes after shipping even when a pre-shipment request is still in flight", async () => {
  const load = vi.mocked(listInStockShipQueue);
  type Items = Awaited<ReturnType<typeof listInStockShipQueue>>;
  let resolveOld!: (items: Items) => void;
  load.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  load.mockResolvedValueOnce([]);

  const url = "https://example.test/api/scan-awb/in-stock-queue";
  const old = GET(new Request(url));
  const fresh = await GET(new Request(`${url}?afterShip=1`));
  expect(await fresh.json()).toMatchObject({ ok: true, count: 0 });
  expect(load).toHaveBeenCalledTimes(2);
  resolveOld([]);
  await old;
});
