import { describe, expect, it } from "vitest";
import { galaxusLabelProduct, isExpressGalaxusParcel } from "./labelProduct";

const orderDate = new Date("2026-12-27T17:03:00Z");
const fast = { id: "fast", arrivalDateEnd: new Date("2026-12-29T23:00:00Z") };
const slow = { id: "slow", arrivalDateEnd: new Date("2027-01-14T23:00:00Z") };

describe("isExpressGalaxusParcel", () => {
  it("a fast order is express", () => {
    expect(isExpressGalaxusParcel({ expressDelivery: true, orderDate, lines: [fast] })).toBe(true);
  });
  it("a normal order never is", () => {
    expect(isExpressGalaxusParcel({ expressDelivery: false, orderDate, lines: [fast] })).toBe(false);
    expect(isExpressGalaxusParcel(null)).toBe(false);
  });
  it("in a mixed order only the parcel with the fast line is express", () => {
    const order = { expressDelivery: true, orderDate, lines: [fast, slow] };
    expect(isExpressGalaxusParcel(order, ["slow"])).toBe(false);
    expect(isExpressGalaxusParcel(order, ["fast"])).toBe(true);
    expect(isExpressGalaxusParcel(order)).toBe(true);
  });
  it("lines not loaded: the order flag decides", () => {
    expect(isExpressGalaxusParcel({ expressDelivery: true, orderDate })).toBe(true);
  });
});

describe("galaxusLabelProduct", () => {
  it("express = PRI, standard = ECO", () => {
    expect(galaxusLabelProduct(true, undefined)).toEqual(["PRI"]);
    expect(galaxusLabelProduct(false, undefined)).toEqual(["ECO"]);
  });
  it("keeps the other services", () => {
    expect(galaxusLabelProduct(true, "SI,ECO")).toEqual(["SI", "PRI"]);
    expect(galaxusLabelProduct(true, "SI")).toEqual(["SI", "PRI"]);
    expect(galaxusLabelProduct(true, "PRI")).toEqual(["PRI"]);
    expect(galaxusLabelProduct(false, "SI,ECO")).toEqual(["SI", "ECO"]);
  });
});
