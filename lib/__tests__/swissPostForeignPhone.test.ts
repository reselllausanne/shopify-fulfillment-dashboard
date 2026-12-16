import { beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/swissPostHttp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/swissPostHttp")>();
  return { ...actual, swissPostHttpsJsonWithRetry: httpMock };
});

import { normalizeSwissPostRecipientPhone, requestSwissPostLabel } from "@/lib/swissPost";

const E2042 = { code: "E2042", message: "Die Telefonnummer (+447000000000) muss zwischen 10 und 20 Zeichen lang sein und mit 0, +41 , 0041 , +423 oder 00423 anfangen." };
const payload = (phone: string | null) => ({
  language: "FR",
  item: { itemID: "order-1", recipient: { name1: "Test", street: "Rue 1", zip: "3267", city: "Seedorf BE", country: "CH", phone }, attributes: { przl: ["PRI"] } },
});
const tokenOk = () => ({ ok: true, status: 200, data: { access_token: "tok", expires_in: 300 } });

describe("recipient phone accepted by Swiss Post", () => {
  it("keeps Swiss and Liechtenstein numbers", () => {
    expect(normalizeSwissPostRecipientPhone("079 123 45 67", "CH")).toBe("+41791234567");
    expect(normalizeSwissPostRecipientPhone("+41 79 123 45 67", "CH")).toBe("+41791234567");
    expect(normalizeSwissPostRecipientPhone("00423 234 56 78", "LI")).toBe("+4232345678");
  });
  it("leaves out a foreign mobile (order #8141: +44)", () => {
    expect(normalizeSwissPostRecipientPhone("+44 7000 000000", "CH")).toBeNull();
    expect(normalizeSwissPostRecipientPhone("06 12 34 56 78", "FR")).toBeNull();
  });
});

describe("Swiss Post answers without a parcel number", () => {
  beforeEach(() => {
    httpMock.mockReset();
    process.env.SWISS_POST_LABEL_ENDPOINT = "https://dcapi.test/label";
    process.env.SWISS_POST_CLIENT_ID = "id";
    process.env.SWISS_POST_CLIENT_SECRET = "secret";
  });

  it("retries once without the refused phone", async () => {
    const sent: any[] = [];
    httpMock.mockImplementation(async (opts: any) => {
      if (opts.label === "token") return tokenOk();
      sent.push(JSON.parse(opts.body));
      if (sent.length === 1) return { ok: true, status: 200, data: { item: { label: [null], errors: [E2042], itemID: "order-1" } } };
      return { ok: true, status: 200, data: { item: { identCode: "996015781700009999" } } };
    });
    const res = await requestSwissPostLabel(payload("+447000000000"));
    expect(res.ok).toBe(true);
    expect(res.healedFields).toEqual(["phone"]);
    expect(sent).toHaveLength(2);
    expect(sent[1].item.recipient.phone).toBeUndefined();
    expect(sent[1].item.itemID).toBe("order-1");
  });

  it("reports any other refusal as a readable rejection, not an ambiguous answer", async () => {
    httpMock.mockImplementation(async (opts: any) => {
      if (opts.label === "token") return tokenOk();
      return { ok: true, status: 200, data: { item: { label: [null], errors: [{ code: "E1234", message: "Ortschaft ungültig" }] } } };
    });
    const res = await requestSwissPostLabel(payload(null));
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.validationErrors[0].error).toContain("Ortschaft");
  });
});
