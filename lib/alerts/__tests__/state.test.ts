import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { diffAlerts, removeRows, rowKey, rowParts, saveSent, supersededKeys } from "../state";
import { alertKey, parseKey, subjectOf, type Alert } from "../types";
import { NOW } from "./fixtures";

const alert = (kind: Alert["kind"], subject: string, level: 1 | 2 = 1, o: Partial<Alert> = {}): Alert => ({
  key: alertKey(kind, subject, level),
  kind,
  level,
  severity: level === 2 ? "urgent" : "warn",
  express: false,
  orderRef: "#1",
  text: `${kind} ${subject}`,
  since: NOW,
  ...o,
});
const row = (kind: string, subject: string, level = 1) => ({ key: `${kind}:${subject}:${level}` });

describe("keys", () => {
  it("round-trips kind, subject and level, even with odd subjects", () => {
    expect(parseKey("TO_BUY:u1:2")).toEqual({ kind: "TO_BUY", subjectId: "u1", level: 2 });
    expect(parseKey("REBUY_PENDING:u1@1765000000000:1")).toEqual({ kind: "REBUY_PENDING", subjectId: "u1@1765000000000", level: 1 });
    expect(alertKey("ORDER_NOT_IN_BOOK", "Sgid://shopify/Order/1", 1)).toBe("ORDER_NOT_IN_BOOK:Sgid_//shopify/Order/1:1");
    expect(subjectOf("TO_BUY:u1:2")).toBe("TO_BUY:u1");
  });
  it("maps to the two columns of the table and back", () => {
    expect(rowParts("TO_BUY:u1:2")).toEqual({ alertType: "TO_BUY", refKey: "u1:2" });
    expect(rowKey(rowParts("TO_BUY:u1:2"))).toBe("TO_BUY:u1:2");
  });
});

describe("what to send, escalate and resolve", () => {
  it("sends an alert nobody was told about", () => {
    const a = alert("TO_BUY", "u1");
    expect(diffAlerts([a], [])).toEqual({ send: [a], escalate: [], resolve: [] });
  });
  it("stays quiet for an alert already open at the same level", () => {
    expect(diffAlerts([alert("TO_BUY", "u1")], [row("TO_BUY", "u1")])).toEqual({ send: [], escalate: [], resolve: [] });
  });
  it("escalates when the level went up, and not when it went down", () => {
    const up = alert("TO_BUY", "u1", 2);
    expect(diffAlerts([up], [row("TO_BUY", "u1", 1)])).toEqual({ send: [], escalate: [up], resolve: [] });
    expect(diffAlerts([alert("TO_BUY", "u1", 1)], [row("TO_BUY", "u1", 2)])).toEqual({ send: [], escalate: [], resolve: [] });
    expect(diffAlerts([up], [row("TO_BUY", "u1", 2)])).toEqual({ send: [], escalate: [], resolve: [] });
  });
  it("resolves a row whose problem is gone", () => {
    expect(diffAlerts([], [row("TO_BUY", "u1"), row("NO_TRACKING", "u2", 2)]).resolve).toEqual(["TO_BUY:u1:1", "NO_TRACKING:u2:2"]);
    expect(diffAlerts([alert("TO_BUY", "u1")], [row("TO_BUY", "u1"), row("TO_BUY", "u9")]).resolve).toEqual(["TO_BUY:u9:1"]);
  });
  it("treats the same subject under two kinds as two alerts", () => {
    const d = diffAlerts([alert("TO_BUY", "u1"), alert("NO_TRACKING", "u1")], [row("TO_BUY", "u1")]);
    expect(d.send.map((a) => a.kind)).toEqual(["NO_TRACKING"]);
  });
  it("resolves nothing when the snapshot was partial, but still sends and escalates", () => {
    const rows = [row("TO_BUY", "gone"), row("TO_BUY", "up", 1)];
    const d = diffAlerts([alert("TO_BUY", "up", 2), alert("TO_BUY", "fresh")], rows, true);
    expect(d.resolve).toEqual([]);
    expect(d.escalate.map((a) => a.key)).toEqual(["TO_BUY:up:2"]);
    expect(d.send.map((a) => a.key)).toEqual(["TO_BUY:fresh:1"]);
    expect(diffAlerts([], rows, false).resolve).toHaveLength(2);
  });
  it("a problem that came back after being resolved rings again", () => {
    const a = alert("TO_BUY", "u1");
    expect(diffAlerts([a], [row("TO_BUY", "u1")]).send).toEqual([]);
    const afterResolve = diffAlerts([], [row("TO_BUY", "u1")]);
    expect(afterResolve.resolve).toEqual(["TO_BUY:u1:1"]);
    expect(diffAlerts([a], []).send).toEqual([a]);
  });
  it("finds the lower-level rows an escalation replaces", () => {
    const up = alert("TO_BUY", "u1", 2);
    expect(supersededKeys([up], [row("TO_BUY", "u1", 1), row("TO_BUY", "u2", 1), row("NO_TRACKING", "u1", 1)])).toEqual(["TO_BUY:u1:1"]);
    expect(supersededKeys([up], [row("TO_BUY", "u1", 2)])).toEqual([]);
  });
});

/** A database that records every call: the persistence is written into scope "book" of StockxOrderAlert. */
function fakeDb() {
  const createMany = vi.fn(async () => ({ count: 0 }));
  const deleteMany = vi.fn(async () => ({ count: 0 }));
  return { db: { stockxOrderAlert: { createMany, deleteMany } } as unknown as PrismaClient, createMany, deleteMany };
}

describe("persistence in StockxOrderAlert", () => {
  it("writes one row per alert with scope book, kind, subject:level and the text", async () => {
    const { db, createMany } = fakeDb();
    await saveSent(db, [alert("TO_BUY", "u1", 2, { orderRef: "#8123", text: "#8123 Dunk : pas acheté" })], NOW);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({ data: [{ scope: "book", alertType: "TO_BUY", refKey: "u1:2", orderRef: "#8123", detail: "#8123 Dunk : pas acheté", sentAt: NOW }], skipDuplicates: true });
  });
  it("deletes the rows of resolved or replaced alerts, only in scope book", async () => {
    const { db, deleteMany } = fakeDb();
    await removeRows(db, ["TO_BUY:u1:1", "NO_TRACKING:u2:2"]);
    expect(deleteMany).toHaveBeenCalledWith({ where: { scope: "book", OR: [{ alertType: "TO_BUY", refKey: "u1:1" }, { alertType: "NO_TRACKING", refKey: "u2:2" }] } });
    const none = fakeDb();
    await removeRows(none.db, []);
    expect(none.deleteMany).not.toHaveBeenCalled();
  });
  it("replaces the lower level when it saves an escalation", async () => {
    const { db, createMany, deleteMany } = fakeDb();
    await saveSent(db, [alert("TO_BUY", "u1", 2)], NOW, ["TO_BUY:u1:1"]);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });
  it("does not touch the table when there is nothing to save", async () => {
    const { db, createMany, deleteMany } = fakeDb();
    await saveSent(db, [], NOW);
    expect(createMany).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
