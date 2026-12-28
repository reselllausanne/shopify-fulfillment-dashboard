import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
const open = vi.fn(() => ({}));
vi.stubGlobal("window", { open, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } });

const plugged = ["Canon TS5300 series"];
const qz = vi.hoisted(() => ({ print: vi.fn(), find: vi.fn() }));
vi.mock("@/app/lib/printStationClient", () => ({ qzPrintPdfOnPrinter: qz.print, findA4Printer: qz.find, listQzPrinters: vi.fn(), loadPrintStationConfig: vi.fn(() => ({})), tryStationAutoPrint: vi.fn() }));

import { loadA4Printer, printDoc, saveA4Printer } from "./print";

const note = { kind: "A4" as const, base64: "JVBERi0=", title: "Bon de livraison", ref: "carton" };

describe("delivery note of a carton: on the Canon, no window", () => {
  beforeEach(() => {
    store.clear();
    open.mockClear();
    qz.print.mockReset().mockImplementation(async (p: string) => (plugged.includes(p) ? { ok: true } : { ok: false, error: "printer_not_found" }));
    qz.find.mockReset().mockResolvedValue(plugged[0]);
  });
  it("no printer chosen on this computer: the Canon is taken and remembered", async () => {
    expect(await printDoc(note)).toMatchObject({ printed: true, how: "qz" });
    expect(loadA4Printer()).toBe("Canon TS5300 series");
    expect(open).not.toHaveBeenCalled();
    await printDoc(note);
    expect(qz.find).toHaveBeenCalledTimes(1);
  });
  it("the chosen printer is gone: the Canon takes over", async () => {
    saveA4Printer("Old HP");
    expect(await printDoc(note)).toMatchObject({ printed: true, how: "qz" });
    expect(loadA4Printer()).toBe("Canon TS5300 series");
  });
  it("a printing error is not sent to a second printer (never two sheets)", async () => {
    saveA4Printer("Canon TS5300 series");
    qz.print.mockResolvedValue({ ok: false, error: "paper jam" });
    await printDoc({ ...note, park: false });
    expect(qz.print).toHaveBeenCalledTimes(1);
    expect(qz.find).not.toHaveBeenCalled();
  });
});
