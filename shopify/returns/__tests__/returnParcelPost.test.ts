import { describe, expect, it } from "vitest";
import { postOfMailpieces } from "../returnParcelPost";

describe("postOfMailpieces", () => {
  it("arrived: the delivery time", () => {
    expect(postOfMailpieces([{ mailpieceId: "1", lastUpdateTimestamp: "2026-12-14T06:52:01Z", status: { status: "DELIVERED", deliveredTimestamp: "2026-12-14T06:52:01Z", title: "Distribué" } }])).toMatchObject({ state: "DELIVERED", at: "2026-12-14T06:52:01Z" });
  });
  it("on the way: La Poste's expected day; the latest of several mailpieces counts", () => {
    const p = postOfMailpieces([
      { lastUpdateTimestamp: "2026-12-01T10:18:47Z", status: { status: "DELIVERED" } },
      { lastUpdateTimestamp: "2026-12-02T18:15:15Z", status: { status: "ON_GOING_DELIVERY", title: "En déplacement", expectedDelivery: { expectedDeliveryDate: { from: "2026-12-04" } } } },
    ]);
    expect(p).toMatchObject({ state: "ON_THE_WAY", expectedFrom: "2026-12-04" });
  });
  it("nothing known: no word", () => {
    expect(postOfMailpieces([])).toBeNull();
    expect(postOfMailpieces([{ status: { status: "NOT_YET_SENT" } }])?.state).toBe("NOT_POSTED");
  });
});
