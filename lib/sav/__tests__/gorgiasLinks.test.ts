import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavTaskRow } from "../tasks";

const orderMatch = vi.fn();
vi.mock("@/app/lib/prisma", () => ({
  prisma: { orderMatch: { findFirst: (args: unknown) => orderMatch(args) }, galaxusOrder: { findFirst: vi.fn() }, decathlonOrder: { findFirst: vi.fn() } },
}));

import { gorgiasReadCache } from "../gorgias";
import { gorgiasLinksForTasks, savGorgiasTicketHref } from "../gorgiasLinks";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const task = (id: string, orderName: string) => ({ id, channel: "SHOPIFY", orderName, orderRef: null }) as unknown as SavTaskRow;
const ticket = { id: 4242, subject: "Commande #8101", status: "open", channel: "email", customer: { id: 7, email: "client@example.com" } };
let fetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  gorgiasReadCache.clear();
  vi.stubEnv("GORGIAS_DOMAIN", "acme");
  vi.stubEnv("GORGIAS_USER_EMAIL", "agent@example.com");
  vi.stubEnv("GORGIAS_EMAIL", "");
  vi.stubEnv("GORGIAS_API_KEY", "k");
  orderMatch.mockReset().mockResolvedValue({ shopifyCustomerEmail: "Client@Example.com" });
  fetch = vi.fn(async (url: string) => (url.includes("/customers?") ? json(200, { data: [{ id: 7 }] }) : json(200, { data: [ticket] })));
  vi.stubGlobal("fetch", fetch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a task's Gorgias ticket", () => {
  it("opens on the app's Gorgias page, where the team reads and answers it, not in Gorgias", async () => {
    expect(savGorgiasTicketHref(4242)).toBe("/sav/gorgias?ticket=4242");
    expect(await gorgiasLinksForTasks([task("t1", "#8101")])).toEqual({ t1: "/sav/gorgias?ticket=4242" });
  });

  it("asks Gorgias once for a customer, whatever the number of tasks, tabs and refreshes within a minute", async () => {
    const tasks = [task("t1", "#8101"), task("t2", "#8102")];
    expect(await gorgiasLinksForTasks(tasks)).toEqual({ t1: "/sav/gorgias?ticket=4242", t2: "/sav/gorgias?ticket=4242" });
    await gorgiasLinksForTasks(tasks);
    await gorgiasLinksForTasks([task("t3", "#8103")]);
    // The customer, then their tickets: two calls in all.
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives no link without an e-mail in our tables, or without Gorgias", async () => {
    orderMatch.mockResolvedValue(null);
    expect(await gorgiasLinksForTasks([task("t1", "#8101")])).toEqual({});
    vi.stubEnv("GORGIAS_API_KEY", "");
    orderMatch.mockResolvedValue({ shopifyCustomerEmail: "client@example.com" });
    expect(await gorgiasLinksForTasks([task("t1", "#8101")])).toEqual({});
    expect(fetch).not.toHaveBeenCalled();
  });
});
