import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("./orderFile", () => ({ loadOrderFiles: vi.fn() }));

import { cardActions, suggestedTemplate, widgetBaseUrl } from "./gorgiasWidget";

describe("widgetBaseUrl", () => {
  it("adds https:// when the server variable has none: a Gorgias link must be absolute", () => {
    expect(widgetBaseUrl({ NEXT_PUBLIC_BASE_URL: "solutions.resell-lausanne.ch" })).toBe("https://solutions.resell-lausanne.ch");
  });
  it("keeps an address that already has a scheme, without the trailing slash", () => {
    expect(widgetBaseUrl({ NEXT_PUBLIC_BASE_URL: "http://127.0.0.1:3300/" })).toBe("http://127.0.0.1:3300");
    expect(widgetBaseUrl({})).toBe("");
  });
});

describe("what the card advises", () => {
  const d = (action: string, verdict: "OK" | "ASK" | "NO", title: string, amount: number | null = null) => ({ action, verdict, title, amount }) as any;
  it("lists what can be done, marks what needs Théo, hides the impossible and the everyday ceiling", () => {
    expect(
      cardActions([d("CANCEL", "OK", "Annuler et rembourser : Dunk", 150), d("REBUY", "ASK", "Racheter : Dunk"), d("RETURN", "NO", "Retour"), d("GESTURE", "OK", "Geste commercial", 20), d("ADDRESS_CHANGE", "OK", "Changer l'adresse")])
    ).toBe("Annuler et rembourser : Dunk (CHF 150.00) · Avec Théo : Racheter : Dunk");
  });
  it("shows the late-order gesture with its amount", () => {
    expect(cardActions([d("GESTURE", "OK", "Geste pour retard", 70)])).toBe("Geste pour retard (CHF 70.00)");
    expect(cardActions([])).toBe("—");
  });
  it("picks the template from the order's state, the most pressing first", () => {
    const base = { late: false, cancelled: false, stages: ["NOT_BOUGHT"], returnStatuses: [] as string[], lostParcel: false };
    expect(suggestedTemplate(base)).toMatch(/^SAV 1\./);
    expect(suggestedTemplate({ ...base, stages: ["BOUGHT", "SHIPPED"] })).toMatch(/^SAV 2\./);
    expect(suggestedTemplate({ ...base, stages: ["SHIPPED", "REMOVED"] })).toMatch(/^SAV 3\./);
    expect(suggestedTemplate({ ...base, late: true })).toMatch(/^SAV 17\./);
    expect(suggestedTemplate({ ...base, late: true, returnStatuses: ["pending_receipt"] })).toMatch(/^SAV 5\./);
    expect(suggestedTemplate({ ...base, returnStatuses: ["completed"] })).toMatch(/^SAV 7\./);
    expect(suggestedTemplate({ ...base, lostParcel: true, late: true })).toMatch(/^SAV 4\./);
  });
});
