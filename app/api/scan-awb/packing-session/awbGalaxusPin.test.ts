import { describe, expect, it } from "vitest";
import {
  awbAlreadyInPackingSession,
  filterGalaxusLinesForAwbPin,
  unitForScan,
} from "@/app/api/scan-awb/packing-session/awbGalaxusPin";

describe("unitForScan", () => {
  const none = new Set<number>();
  const line = { ordered: 3, shipped: 1, reserved: 0, inSession: none };
  it("the first units left unless the desk saw others leaving", () => {
    expect(unitForScan(line)).toBe(1);
    expect(unitForScan({ ...line, seen: [1] })).toBe(0);
    expect(unitForScan({ ...line, seen: [1], inSession: new Set([0]) })).toBe(2);
    expect(unitForScan({ ...line, seen: [1], inSession: new Set([0, 2]) })).toBeNull();
  });
  it("a pair reserved for the first unit is accepted when the second one left (219344654)", () => {
    expect(unitForScan({ ...line, seen: [1], unitPin: 0 })).toBe(0);
    expect(unitForScan({ ...line, seen: [1], unitPin: 1 })).toBeNull();
    expect(unitForScan({ ...line, unitPin: 0 })).toBeNull();
    expect(unitForScan({ ...line, seen: [1], unitPin: 2, awbUnit: 0 })).toBeNull();
  });
  it("a parcel goes to the unit it was bought for, one still in a shipment being prepared included", () => {
    expect(unitForScan({ ...line, seen: [1], awbUnit: 0 })).toBe(0);
    expect(unitForScan({ ...line, seen: [1], awbUnit: 1 })).toBeNull();
    expect(unitForScan({ ...line, shipped: 0, reserved: 1, awbUnit: 0 })).toBe(0);
    expect(unitForScan({ ...line, awbUnit: 2, inSession: new Set([2]) })).toBeNull();
    expect(unitForScan({ ...line, awbUnit: 7 })).toBeNull();
  });
});

describe("filterGalaxusLinesForAwbPin", () => {
  const lines = [
    { id: "line-a", order: { galaxusOrderId: "111" } },
    { id: "line-b", order: { galaxusOrderId: "222" } },
  ];

  it("returns all lines when no pin", () => {
    expect(filterGalaxusLinesForAwbPin(lines, null)).toHaveLength(2);
  });

  it("restricts to pinned Galaxus order ref", () => {
    expect(
      filterGalaxusLinesForAwbPin(lines, { galaxusOrderRef: "111" }).map((l) => l.id)
    ).toEqual(["line-a"]);
  });

  it("restricts to pinned line when provided", () => {
    expect(
      filterGalaxusLinesForAwbPin(lines, {
        galaxusOrderRef: "111",
        galaxusOrderLineId: "line-a",
      })
    ).toHaveLength(1);
  });
});

describe("awbAlreadyInPackingSession", () => {
  it("detects duplicate AWB in session scan codes", () => {
    expect(
      awbAlreadyInPackingSession({
        awbCandidates: ["190108095494"],
        sessionScanCodes: ["190108095494"],
        normalize: (raw) => [raw.replace(/\s/g, "")],
      })
    ).toBe(true);
  });

  it("allows new AWB", () => {
    expect(
      awbAlreadyInPackingSession({
        awbCandidates: ["190108095494"],
        sessionScanCodes: ["198686785967"],
        normalize: (raw) => [raw],
      })
    ).toBe(false);
  });
});
