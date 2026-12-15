import { beforeEach, describe, expect, it } from "vitest";
import { ages, enabledLoops, heartbeatsNow, resetHeartbeats, touch } from "../heartbeat";
import { env } from "./fixtures";

beforeEach(() => resetHeartbeats());

describe("heartbeats", () => {
  it("ages are null until a loop touched, then the time since", () => {
    expect(ages(1_000).orderbook).toBeNull();
    touch("orderbook", undefined, 400);
    touch("mail", undefined, 900);
    const a = ages(1_000);
    expect(a.orderbook).toBe(600);
    expect(a.mail).toBe(100);
    expect(a.stockxSync).toBeNull();
    expect(a.inbound).toBeNull();
  });

  it("counts the passes in a row in which a channel failed, and resets on success", () => {
    const pass = (shopify: boolean, galaxus = true) => touch("orderbook", { channels: { shopify: { ok: shopify }, galaxus: { ok: galaxus } } });
    pass(false);
    pass(false);
    pass(false, false);
    expect(heartbeatsNow(Date.now(), env()).loops.orderbook.failStreaks).toEqual({ shopify: 3, galaxus: 1 });
    pass(true);
    expect(heartbeatsNow(Date.now(), env()).loops.orderbook.failStreaks).toEqual({ shopify: 0, galaxus: 0 });
  });

  it("leaves a channel alone in a pass that did not read it (Shopify is paced)", () => {
    touch("orderbook", { channels: { shopify: { ok: false } } });
    touch("orderbook", { channels: { galaxus: { ok: true } } });
    expect(heartbeatsNow(Date.now(), env()).loops.orderbook.failStreaks.shopify).toBe(1);
  });

  it("knows which loops this process runs, from the loops' own flags", () => {
    expect(enabledLoops(env())).toEqual({ orderbook: false, stockxSync: false, mail: false, inbound: false });
    const flags = env({ ORDERBOOK_SYNC: "1", ORDERBOOK_STOCKX_SYNC: "1", STOCKX_INBOUND_SYNC: "1", ORDERBOOK_MAIL_TRACKING: "1" });
    // The mail loop does not start without a mailbox.
    expect(enabledLoops(flags)).toEqual({ orderbook: true, stockxSync: true, mail: false, inbound: true });
    expect(enabledLoops(env({ ...flags, STOCKX_OTP_IMAP_USER: "u", STOCKX_OTP_IMAP_PASSWORD: "p" })).mail).toBe(true);
  });

  it("builds the snapshot shape the rules read", () => {
    touch("stockxSync", undefined, 5_000);
    const hb = heartbeatsNow(10_000, env({ ORDERBOOK_STOCKX_SYNC: "1" }));
    expect(hb.loops.stockxSync).toEqual({ enabled: true, lastAt: new Date(5_000), failStreaks: {} });
    expect(hb.loops.mail.lastAt).toBeNull();
    expect(hb.startedAt).toBeInstanceOf(Date);
  });
});
