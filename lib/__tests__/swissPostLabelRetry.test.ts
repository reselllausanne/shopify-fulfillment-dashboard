import { beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/swissPostHttp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/swissPostHttp")>();
  return { ...actual, swissPostHttpsJsonWithRetry: httpMock };
});

import { requestSwissPostLabel } from "@/lib/swissPost";

const basePayload = () => ({
  language: "FR",
  item: {
    itemID: "item-1",
    recipient: {
      personallyAddressed: true,
      name1: "Fournier",
      firstName: "Fabrice",
      street: "Rue des Finettes 10, Code bâtiment 1910",
      zip: "1920",
      city: "Martigny",
      country: "CH",
      phone: null,
    },
    attributes: { przl: ["PRI"] },
  },
});

function tokenOk() {
  return { ok: true, status: 200, data: { access_token: "tok", expires_in: 300 } };
}

describe("requestSwissPostLabel auto-heal", () => {
  beforeEach(() => {
    httpMock.mockReset();
    process.env.SWISS_POST_LABEL_ENDPOINT = "https://dcapi.test/label";
    process.env.SWISS_POST_CLIENT_ID = "id";
    process.env.SWISS_POST_CLIENT_SECRET = "secret";
  });

  it("retries once with healed street after recipient Pattern 400", async () => {
    const sentBodies: any[] = [];
    httpMock.mockImplementation(async (opts: any) => {
      if (opts.label === "token") return tokenOk();
      sentBodies.push(JSON.parse(opts.body));
      if (sentBodies.length === 1) {
        return {
          ok: false,
          status: 400,
          data: [
            {
              field: "item.recipient.street",
              error: "Pattern",
              rejectedValue: "Rue des Finettes 10, Code bâtiment 1910",
            },
          ],
        };
      }
      return { ok: true, status: 200, data: { item: { identCode: "996015781700009989" } } };
    });

    const res = await requestSwissPostLabel(basePayload());

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.healedFields).toEqual(["name2", "street"]);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].item.recipient.street).toBe("Rue des Finettes 10, Code bâtiment 1910");
    expect(sentBodies[1].item.recipient.street).toBe("Rue des Finettes 10");
    expect(sentBodies[1].item.recipient.name2).toBe("Code bâtiment 1910");
    // same itemID on retry: first attempt created nothing
    expect(sentBodies[1].item.itemID).toBe("item-1");
  });

  it("does not retry non-recipient 400s; returns them for the caller", async () => {
    const sent: any[] = [];
    httpMock.mockImplementation(async (opts: any) => {
      if (opts.label === "token") return tokenOk();
      sent.push(opts.body);
      return {
        ok: false,
        status: 400,
        data: [{ field: "item.attributes.przl", error: "Invalid" }],
      };
    });

    const res = await requestSwissPostLabel(basePayload());

    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.healedFields).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("returns the second failure if the healed retry is still rejected", async () => {
    httpMock.mockImplementation(async (opts: any) => {
      if (opts.label === "token") return tokenOk();
      return {
        ok: false,
        status: 400,
        data: [{ field: "item.recipient.street", error: "Pattern" }],
      };
    });

    const res = await requestSwissPostLabel(basePayload());

    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.healedFields).toEqual(["name2", "street"]);
    expect(httpMock.mock.calls.filter((c) => c[0].label === "label")).toHaveLength(2);
  });
});
