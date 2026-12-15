import { describe, expect, it } from "vitest";
import { buildSystemStatus, renderDigest, systemLine } from "../digest";
import { CFG, hAgo, loops, mAgo, snap } from "./fixtures";
import { alertKey, type Alert, type SystemStatus } from "../types";

/** 07:30 in Zurich (winter: UTC+1). */
const MORNING = new Date("2026-12-10T06:30:00.000Z");

const alert = (n: number, o: Partial<Alert> = {}): Alert => ({
  key: alertKey("TO_BUY", `u${n}`, 1),
  kind: "TO_BUY",
  level: 1,
  severity: "warn",
  express: false,
  orderRef: `#${n}`,
  text: `#${n} Dunk Low 42 : pas acheté depuis 30 h`,
  since: hAgo(30),
  ...o,
});

const OK: SystemStatus = { book: { ok: true, at: new Date("2026-12-10T06:28:00.000Z") }, stockx: { ok: true, at: mAgo(5) }, mail: { ok: true, at: mAgo(5) }, haltSince: null };

describe("renderDigest", () => {
  it("renders the page of the morning", () => {
    const urgent = alert(8123, { express: true, severity: "urgent", text: "#8123 Dunk Low 42 (express) : pas acheté depuis 9 h", since: hAgo(9) });
    const late = alert(8100, { level: 2, severity: "urgent", text: "#8100 Samba 41 : pas acheté depuis 2 j", since: hAgo(50) });
    const watch = [1, 2, 3, 4].map((n) => alert(n, { since: hAgo(30 + n) }));
    const text = renderDigest([...watch, late, urgent], { ...OK, haltSince: new Date("2026-12-10T01:10:00.000Z") }, MORNING);
    expect(text.split("\n")).toEqual([
      "Resell 07:30 · 2 en retard · 4 à surveiller",
      "RETARD",
      "- #8123 Dunk Low 42 (express) : pas acheté depuis 9 h",
      "- #8100 Samba 41 : pas acheté depuis 2 j",
      "A SURVEILLER",
      "- #4 Dunk Low 42 : pas acheté depuis 30 h",
      "- #3 Dunk Low 42 : pas acheté depuis 30 h",
      "- #2 Dunk Low 42 : pas acheté depuis 30 h",
      "- #1 Dunk Low 42 : pas acheté depuis 30 h",
      "SYSTEME : carnet OK 07:28 · StockX OK · mails OK · buyer en halt depuis 02:10",
    ]);
  });

  it("is sent even when empty", () => {
    const text = renderDigest([], OK, MORNING);
    expect(text.split("\n")).toEqual(["Resell 07:30 · 0 en retard · 0 à surveiller", "Rien à signaler.", "SYSTEME : carnet OK 07:28 · StockX OK · mails OK · buyer OK"]);
  });

  it("puts express first, then the oldest", () => {
    const a = alert(1, { since: hAgo(10) });
    const b = alert(2, { since: hAgo(40) });
    const c = alert(3, { since: hAgo(20), express: true, severity: "urgent" });
    const d = alert(4, { since: hAgo(60), severity: "urgent", level: 2 });
    const lines = renderDigest([a, b, c, d], OK, MORNING).split("\n");
    expect(lines.indexOf("- #3 Dunk Low 42 : pas acheté depuis 30 h")).toBeLessThan(lines.indexOf("- #4 Dunk Low 42 : pas acheté depuis 30 h"));
    expect(lines.indexOf("- #2 Dunk Low 42 : pas acheté depuis 30 h")).toBeLessThan(lines.indexOf("- #1 Dunk Low 42 : pas acheté depuis 30 h"));
  });

  it("never goes over 12 lines and says how many are left", () => {
    const many = Array.from({ length: 40 }, (_, i) => alert(i + 1, { since: hAgo(30 + i) }));
    const lines = renderDigest(many, OK, MORNING).split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[0]).toBe("Resell 07:30 · 0 en retard · 40 à surveiller");
    expect(lines.at(-2)).toMatch(/^\+\d+ autres$/);
    const shown = lines.filter((l) => l.startsWith("- ")).length;
    expect(lines.at(-2)).toBe(`+${40 - shown} autres`);
    expect(lines.at(-1)?.startsWith("SYSTEME")).toBe(true);
  });

  it("keeps the late ones when both sections overflow", () => {
    const late = Array.from({ length: 15 }, (_, i) => alert(i + 1, { severity: "urgent", level: 2, since: hAgo(60 + i) }));
    const watch = Array.from({ length: 5 }, (_, i) => alert(100 + i));
    const lines = renderDigest([...watch, ...late], OK, MORNING).split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[1]).toBe("RETARD");
    expect(lines.some((l) => /^- #10\d /.test(l))).toBe(false);
    expect(lines.at(-2)).toMatch(/^\+\d+ autres$/);
  });

  it("fits a small second section next to a long first one", () => {
    const late = Array.from({ length: 4 }, (_, i) => alert(i + 1, { severity: "urgent", level: 2 }));
    const watch = Array.from({ length: 3 }, (_, i) => alert(100 + i));
    const lines = renderDigest([...late, ...watch], OK, MORNING).split("\n");
    expect(lines).toHaveLength(1 + 1 + 4 + 1 + 3 + 1);
    expect(lines.some((l) => l.startsWith("+"))).toBe(false);
  });
});

describe("the SYSTEME line", () => {
  it("names each part, and what is off", () => {
    expect(systemLine({ book: null, stockx: null, mail: null, haltSince: null }, MORNING)).toBe("SYSTEME : carnet off · StockX off · mails off · buyer OK");
    expect(systemLine({ book: { ok: false, at: new Date("2026-12-10T05:10:00.000Z") }, stockx: { ok: false, at: null }, mail: { ok: false, at: null }, haltSince: null }, MORNING)).toBe(
      "SYSTEME : carnet KO (dernier 06:10) · StockX muet · mails muets · buyer OK"
    );
  });
  it("gives the date of a halt that began on another day, and warns about a partial read", () => {
    expect(systemLine({ ...OK, haltSince: new Date("2026-12-09T21:10:00.000Z"), partial: true }, MORNING)).toBe("SYSTEME : carnet OK 07:28 · StockX OK · mails OK · buyer en halt depuis 09.12 22:10 · lecture partielle");
  });
  it("is built from the heartbeats", () => {
    const s = snap({
      heartbeats: { startedAt: hAgo(10), loops: loops({ orderbook: { enabled: true, lastAt: mAgo(2) }, stockxSync: { enabled: true, lastAt: mAgo(200) }, mail: { enabled: false } }) },
      halt: { since: hAgo(3), reason: "x" },
    });
    const sys = buildSystemStatus(s, new Date(mAgo(0)), CFG);
    expect(sys.book?.ok).toBe(true);
    expect(sys.stockx?.ok).toBe(false);
    expect(sys.mail).toBeNull();
    expect(sys.haltSince).toEqual(hAgo(3));
  });
});
