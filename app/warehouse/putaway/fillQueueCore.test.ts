import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FillQueueCore, restore, type FillDeps, type FillItem, type FillState } from "./fillQueueCore";

const label = () => `${randomUUID()}-CH01`;
const LEVEL_A = "CH01-C-R04-T02-N01";
const LEVEL_B = "CH01-C-R04-T02-N02";

class Offline extends Error {}
class Expired extends Error {}

function harness(opts: { send?: (item: FillItem, attempt: number) => Promise<Partial<FillItem>>; initial?: FillState } = {}) {
  const sentKeys: string[] = [];
  const recorded: { key: string; code: string; level: string | null }[] = [];
  const attempts = new Map<string, number>();
  let saved: FillState = { items: [], levelCode: null };
  const failed: FillItem[] = [];
  let n = 0;
  const deps: FillDeps = {
    async send(item) {
      const a = (attempts.get(item.key) ?? 0) + 1;
      attempts.set(item.key, a);
      sentKeys.push(item.key);
      const out = opts.send ? await opts.send(item, a) : {};
      if (item.kind === "PAIR") recorded.push({ key: item.key, code: item.code, level: item.levelCode });
      return out;
    },
    judge: (err) => (err instanceof Expired ? "stop" : err instanceof Offline ? "retry" : "refuse"),
    save: (s) => {
      saved = JSON.parse(JSON.stringify(s));
    },
    changed: () => undefined,
    failed: (i) => failed.push(i),
    newKey: () => `fil-${++n}`,
    sleep: async () => undefined,
    now: () => 0,
  };
  const q = new FillQueueCore(deps, opts.initial);
  return { q, sentKeys, recorded, attempts, failed, saved: () => saved };
}

describe("« Remplir un niveau » — scanning at the chain", () => {
  it("writes scans down at once and sends them in order, each pair with the level open when it was scanned", async () => {
    const h = harness();
    const [p1, p2, p3] = [label(), label(), label()];
    expect(h.q.enqueue(p1).tone).toBe("error"); // no level yet: refused at once, nothing queued
    expect(h.q.items).toHaveLength(0);
    h.q.enqueue(LEVEL_A);
    h.q.enqueue(p1);
    h.q.enqueue(p2);
    h.q.enqueue(LEVEL_B); // the next level, while the first pairs are not sent yet
    h.q.enqueue(p3);
    expect(h.q.counts.waiting).toBe(5);
    expect(h.saved().items).toHaveLength(5); // on the device before anything is sent
    await h.q.pump();
    expect(h.recorded.map((r) => [r.code.slice(0, 8), r.level])).toEqual([
      [p1.slice(0, 8), LEVEL_A],
      [p2.slice(0, 8), LEVEL_A],
      [p3.slice(0, 8), LEVEL_B],
    ]);
    expect(h.q.counts).toEqual({ waiting: 0, ok: 3, errors: 0 });
  });

  it("a lost answer sends the same scan again with the same key, and keeps the order", async () => {
    const h = harness({
      send: async (item, attempt) => {
        if (item.kind === "PAIR" && attempt < 3 && item.key === "fil-2") throw new Offline("network");
        return {};
      },
    });
    h.q.enqueue(LEVEL_A);
    const [p1, p2] = [label(), label()];
    h.q.enqueue(p1);
    h.q.enqueue(p2);
    await h.q.pump();
    expect(h.attempts.get("fil-2")).toBe(3);
    expect(h.sentKeys).toEqual(["fil-1", "fil-2", "fil-2", "fil-2", "fil-3"]);
    expect(h.recorded.map((r) => r.code)).toEqual([p1, p2]);
    expect(h.q.offline).toBeNull();
  });

  it("a refused scan is marked and told, the next ones still go", async () => {
    const h = harness({
      send: async (item) => {
        if (item.key === "fil-2") throw new Error("Cette paire n'est pas présente en stock.");
        return {};
      },
    });
    h.q.enqueue(LEVEL_A);
    h.q.enqueue(label());
    h.q.enqueue(label());
    await h.q.pump();
    expect(h.q.items.map((i) => i.status)).toEqual(["ok", "error", "ok"]);
    expect(h.failed.map((i) => i.text)).toEqual(["Cette paire n'est pas présente en stock."]);
  });

  it("an expired session stops the sending without losing a scan; « Reprendre » sends the rest", async () => {
    let expired = true;
    const h = harness({
      send: async (item) => {
        if (item.kind === "PAIR" && expired) throw new Expired("401");
        return {};
      },
    });
    h.q.enqueue(LEVEL_A);
    h.q.enqueue(label());
    h.q.enqueue(label());
    await h.q.pump();
    expect(h.q.stopped).toBeTruthy();
    expect(h.q.counts.waiting).toBe(2);
    expect(await h.q.pump()).toBe(0); // nothing leaves while stopped
    expired = false;
    await h.q.resume();
    expect(h.q.counts).toMatchObject({ waiting: 0, ok: 2 });
  });

  it("a reload brings back the scans not sent (one cut off while sending included) and sends them with their keys", async () => {
    const first = harness({
      send: async (item) => {
        if (item.key === "fil-3") throw new Offline("cut");
        return {};
      },
    });
    first.q.enqueue(LEVEL_A);
    first.q.enqueue(label());
    first.q.enqueue(label());
    // The page dies while fil-3 is being sent: what the device holds is the last save.
    const stored = first.saved();
    stored.items = stored.items.map((i) => (i.key === "fil-3" ? { ...i, status: "sending" } : i));
    const back = restore(JSON.stringify(stored));
    expect(back.items.map((i) => i.status)).toEqual(["waiting", "waiting", "waiting"]);
    const second = harness();
    second.q.load(back);
    second.q.load(back); // read twice (strict mode): no double
    expect(second.q.items).toHaveLength(3);
    expect(second.q.levelCode).toBe(LEVEL_A);
    await second.q.pump();
    expect(second.sentKeys).toEqual(["fil-1", "fil-2", "fil-3"]);
  });

  it("a box barcode is refused at once; a code that is not a label goes to the server to be read", async () => {
    const h = harness();
    h.q.enqueue(LEVEL_A);
    expect(h.q.enqueue("196214155336").tone).toBe("error");
    h.q.enqueue("SOMETHING-ELSE");
    expect(h.q.items[1]).toMatchObject({ kind: "PAIR", unitId: null, levelCode: LEVEL_A });
  });

  it("keeps a bounded list: every scan not sent, and the last answered ones", async () => {
    const h = harness();
    h.q.enqueue(LEVEL_A);
    for (let i = 0; i < 320; i += 1) h.q.enqueue(label());
    expect(h.q.items).toHaveLength(321); // all still waiting
    await h.q.pump();
    expect(h.q.items.length).toBeLessThanOrEqual(300);
    h.q.clearDone();
    expect(h.q.items).toHaveLength(0);
  });
});
