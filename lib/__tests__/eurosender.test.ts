import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEurosenderOrder, customsHsCode, shouldShipWithEurosender } from "@/lib/eurosender";

afterEach(() => vi.unstubAllEnvs());

describe("eurosender", () => {
  it("is used only abroad and only when enabled", () => {
    vi.stubEnv("EUROSENDER_API_KEY", "k");
    vi.stubEnv("EUROSENDER_ENABLE", "0");
    expect(shouldShipWithEurosender("FR")).toBe(false);
    vi.stubEnv("EUROSENDER_ENABLE", "1");
    expect(shouldShipWithEurosender("FR")).toBe(true);
    expect(shouldShipWithEurosender("CH")).toBe(false);
    expect(shouldShipWithEurosender(null)).toBe(false);
  });

  it("picks the shoe customs code and refuses non-shoes", () => {
    expect(customsHsCode("Nike Dunk Low Panda")).toBe("640399");
    expect(customsHsCode("Nike Air Max Flyknit")).toBe("640411");
    expect(customsHsCode("Yeezy Slide Onyx")).toBe("640299");
    expect(() => customsHsCode("Supreme Box Logo Hoodie")).toThrow();
  });

  it("declares the paid price, Vietnam, DAP", () => {
    for (const [k, v] of Object.entries({
      SWISS_POST_CUSTOMER_NAME1: "Shop",
      SWISS_POST_CUSTOMER_STREET: "Street 1",
      SWISS_POST_CUSTOMER_ZIP: "1030",
      SWISS_POST_CUSTOMER_CITY: "Bussigny",
      EUROSENDER_SENDER_PHONE: "+41000000000",
      EUROSENDER_SENDER_EMAIL: "sender@example.com",
    })) vi.stubEnv(k, v);
    const order = buildEurosenderOrder({
      orderName: "#1",
      recipient: {
        name: "A B", street: "1 rue X", zip: "75011", city: "Paris",
        country: "FR", phone: "+33000000000", email: "a@example.com",
      },
      lines: [{ title: "Nike Dunk Low", quantity: 1, unitValue: 167.99, currency: "EUR" }],
    });
    expect(order.parcels.packages[0].value).toBe(168);
    expect(order.customsDeclaration.incoterm).toBe("DAP");
    expect(order.customsDeclaration.items[0]).toMatchObject({ unitValue: 167.99, countryOfManufacture: "VN" });
  });

  it("a customer without a phone gets ours: the parcel never waits on it", () => {
    for (const [k, v] of Object.entries({
      SWISS_POST_CUSTOMER_NAME1: "Shop",
      SWISS_POST_CUSTOMER_STREET: "Street 1",
      SWISS_POST_CUSTOMER_ZIP: "1030",
      SWISS_POST_CUSTOMER_CITY: "Bussigny",
      EUROSENDER_SENDER_PHONE: "+41000000000",
      EUROSENDER_SENDER_EMAIL: "sender@example.com",
    })) vi.stubEnv(k, v);
    const order = buildEurosenderOrder({
      orderName: "#2",
      recipient: { name: "A B", street: "1 rue X", zip: "75011", city: "Paris", country: "FR", phone: null, email: "a@example.com" },
      lines: [{ title: "Nike Dunk Low", quantity: 1, unitValue: 100, currency: "EUR" }],
    });
    expect(JSON.stringify(order)).toContain("+41000000000");
  });

  it("the courier collects at the pickup place given (the website's Shopify location)", () => {
    for (const [k, v] of Object.entries({
      SWISS_POST_CUSTOMER_NAME1: "Shop",
      SWISS_POST_CUSTOMER_STREET: "Street 1",
      SWISS_POST_CUSTOMER_ZIP: "1030",
      SWISS_POST_CUSTOMER_CITY: "Bussigny",
      EUROSENDER_SENDER_PHONE: "+41000000000",
      EUROSENDER_SENDER_EMAIL: "sender@example.com",
    })) vi.stubEnv(k, v);
    const order = buildEurosenderOrder({
      orderName: "#3",
      recipient: { name: "A B", street: "1 rue X", zip: "75011", city: "Paris", country: "FR", phone: "+33000000000", email: "a@example.com" },
      lines: [{ title: "Nike Dunk Low", quantity: 1, unitValue: 100, currency: "EUR" }],
      pickup: { name: "Depot / Shop", street: "Rue Y 10", zip: "1163", city: "Etoy" },
    });
    expect(order.shipment.pickupAddress).toEqual({ country: "CH", zip: "1163", city: "Etoy", street: "Rue Y 10" });
    expect(order.shipment.pickupContact).toMatchObject({ name: "Depot / Shop", phone: "+41000000000" });
    // The exporter stays the company.
    expect(order.customsDeclaration.exporter.address).toMatchObject({ city: "Bussigny" });
  });
});

describe("pickup as late as possible today", () => {
  it("takes the latest end and the latest start before it", async () => {
    const { latestPickupWindow } = await import("@/lib/eurosender");
    expect(latestPickupWindow({ timeFrom: ["14:30", "15:00", "15:30", "16:00"], timeTo: ["16:30", "17:00", "17:30", "18:00"] })).toEqual({ from: "16:00", to: "18:00" });
    expect(latestPickupWindow({ timeFrom: [], timeTo: [] })).toBeNull();
  });
  it("today in Zurich on weekdays, none on weekends", async () => {
    const { todayPickupDate } = await import("@/lib/eurosender");
    expect(todayPickupDate(new Date("2026-12-15T22:30:00Z"))).toBe("2026-12-15");
    expect(todayPickupDate(new Date("2026-12-14T23:30:00Z"))).toBe("2026-12-15");
    expect(todayPickupDate(new Date("2026-12-19T10:00:00Z"))).toBeNull();
  });
});
