import { describe, expect, it } from "vitest";
import { sanitizeStreetForSwissPost } from "@/lib/swissPostRecipient";
import {
  describeSwissPostValidationErrors,
  healSwissPostPayloadRecipient,
  parseSwissPostValidationErrors,
} from "@/lib/swissPostRecipientHeal";

function payload(recipient: Record<string, any>) {
  return { language: "FR", item: { itemID: "x", recipient, attributes: { przl: ["PRI"] } } };
}

describe("parseSwissPostValidationErrors", () => {
  it("parses Swiss Post 400 array", () => {
    expect(
      parseSwissPostValidationErrors([
        { field: "item.recipient.street", error: "Pattern", rejectedValue: "Rue X 10, Code bâtiment 1910" },
      ])
    ).toEqual([
      { field: "item.recipient.street", error: "Pattern", rejectedValue: "Rue X 10, Code bâtiment 1910" },
    ]);
  });

  it("returns [] for unknown shapes", () => {
    expect(parseSwissPostValidationErrors({ raw: "<html>" })).toEqual([]);
    expect(parseSwissPostValidationErrors(null)).toEqual([]);
  });
});

describe("sanitizeStreetForSwissPost (Shopify address1 + address2)", () => {
  it("drops the building-code tail that Pattern rejected", () => {
    expect(sanitizeStreetForSwissPost("Rue des Finettes 10", "Code bâtiment 1910")).toBe("Rue des Finettes 10");
  });
});

describe("healSwissPostPayloadRecipient", () => {
  const original = payload({
    personallyAddressed: true,
    name1: "Fournier",
    firstName: "Fabrice",
    name2: null,
    name3: null,
    street: "Rue des Finettes 10, Code bâtiment 1910",
    zip: "1920",
    city: "Martigny",
    country: "CH",
    phone: null,
    email: "a@b.ch",
  });

  it("re-sanitizes a rejected street and keeps the tail as name2", () => {
    const healed = healSwissPostPayloadRecipient(original, [
      { field: "item.recipient.street", error: "Pattern" },
    ]);
    expect(healed.changedFields).toEqual(["name2", "street"]);
    expect(healed.payload.item.recipient.street).toBe("Rue des Finettes 10");
    expect(healed.payload.item.recipient.name2).toBe("Code bâtiment 1910");
    // untouched fields survive
    expect(healed.payload.item.recipient.name1).toBe("Fournier");
    expect(healed.payload.item.recipient.zip).toBe("1920");
    // original payload not mutated
    expect(original.item.recipient.street).toBe("Rue des Finettes 10, Code bâtiment 1910");
  });

  it("ignores non-recipient rejections", () => {
    const healed = healSwissPostPayloadRecipient(original, [
      { field: "item.notification[0].communication.email", error: "Pattern" },
    ]);
    expect(healed.changedFields).toEqual([]);
    expect(healed.payload).toBe(original);
  });

  it("drops an optional field that cannot be healed (phone)", () => {
    const withPhone = payload({ ...original.item.recipient, phone: "+4179 abc" });
    const healed = healSwissPostPayloadRecipient(withPhone, [
      { field: "item.recipient.phone", error: "Pattern" },
    ]);
    expect(healed.changedFields).toEqual(["phone"]);
    expect(healed.payload.item.recipient.phone).toBeNull();
  });

  it("does not drop a required field it cannot heal", () => {
    const badCity = payload({ ...original.item.recipient, city: "!!!" });
    const healed = healSwissPostPayloadRecipient(badCity, [
      { field: "item.recipient.city", error: "Pattern" },
    ]);
    expect(healed.changedFields).toEqual([]);
  });

  it("reports nothing to do when the field is already clean", () => {
    const healed = healSwissPostPayloadRecipient(original, [
      { field: "item.recipient.zip", error: "Pattern" },
    ]);
    expect(healed.changedFields).toEqual([]);
  });
});

describe("describeSwissPostValidationErrors", () => {
  it("names the rejected recipient field for ops", () => {
    expect(
      describeSwissPostValidationErrors([{ field: "item.recipient.street", error: "Pattern" }])
    ).toBe("Swiss Post a refusé l'étiquette: destinataire.street (Pattern).");
  });
});
