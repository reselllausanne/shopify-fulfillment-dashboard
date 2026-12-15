import { afterAll, describe, expect, it } from "vitest";
import * as printing from "../printing";
import { HAS_DB, closeTestDb, makeWorld, op, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

/** A CUPS queue of the server (a test print names its printer: no route needed). */
async function cupsPrinter(w: World) {
  const printer = await printing.createPrinter(w.db, { siteId: w.site.id, name: "Inateck CUPS", adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30 });
  return printer;
}
const testPrint = async (w: World, printerId: string) => {
  const out = await printing.enqueueTestPrint(w.db, { opKey: op("tp"), stationId: w.station.id, printerId }, w.ctx);
  if (out.status !== "QUEUED") throw new Error("test print not queued");
  return out.jobId;
};

d("CUPS_LOCAL printers: the server prints the label itself, no browser bridge", () => {
  it("claims the job, sends the exact PDF to the queue at the label's size, and marks it SENT", async () => {
    const w = await makeWorld();
    const printer = await cupsPrinter(w);
    const jobId = await testPrint(w, printer.id);

    const sent: printing.LocalPrintRequest[] = [];
    const r = await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async (req) => void sent.push(req) }, w.ctx);
    expect(r).toEqual({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ queue: "Inateck_PR40", widthMm: 50, heightMm: 30 });
    expect(sent[0].jobName).toBe(`entrepot-${jobId.slice(0, 8)}`);
    const pdf = sent[0].pdf.toString("latin1");
    expect(pdf.startsWith("%PDF-")).toBe(true);
    // The page is the label's own size: 50 x 30 mm in points, never rotated or rescaled.
    const box = pdf.match(/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
    expect(Number(box![1])).toBeCloseTo((50 * 72) / 25.4, 1);
    expect(Number(box![2])).toBeCloseTo((30 * 72) / 25.4, 1);

    expect((await printing.getPrintJob(w.db, jobId)).status).toBe("SENT");
    // A burst of labels that share the queue and the size is one spooler job (the printer does not stop between them).
    const burst = [await testPrint(w, printer.id), await testPrint(w, printer.id), await testPrint(w, printer.id)];
    const burstSent: printing.LocalPrintRequest[] = [];
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async (req) => void burstSent.push(req) }, w.ctx)).toEqual({ sent: 3, failed: 0 });
    expect(burstSent).toHaveLength(1);
    expect(burstSent[0].pdf.toString("latin1").match(/\/Type \/Page /g)).toHaveLength(3);
    for (const id of burst) expect((await printing.getPrintJob(w.db, id)).status).toBe("SENT");
    // Nothing left to do on the next turn: a job is never printed twice.
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async (req) => void sent.push(req) }, w.ctx)).toEqual({ sent: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("a refusal from CUPS fails the job with the reason, keeps it retryable, and sends nothing twice", async () => {
    const w = await makeWorld();
    const printer = await cupsPrinter(w);
    const jobId = await testPrint(w, printer.id);

    const refused = await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => Promise.reject(new Error("lp: file d'impression inconnue")) }, w.ctx);
    expect(refused).toEqual({ sent: 0, failed: 1 });
    expect(await printing.getPrintJob(w.db, jobId)).toMatchObject({ status: "FAILED", lastError: "lp: file d'impression inconnue" });
    expect((await printing.getPrinter(w.db, printer.id)).lastError).toBe("lp: file d'impression inconnue");
    // FAILED is not picked up again on its own...
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => undefined }, w.ctx)).toEqual({ sent: 0, failed: 0 });
    // ...the operator retries it explicitly, and it goes out.
    await printing.actOnPrintJob(w.db, { jobId, action: "RETRY" }, w.ctx);
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => undefined }, w.ctx)).toEqual({ sent: 1, failed: 0 });
    expect((await printing.getPrintJob(w.db, jobId)).status).toBe("SENT");
  });

  it("a server that cannot print fails the job instead of leaving it claimed", async () => {
    const w = await makeWorld();
    const printer = await cupsPrinter(w);
    const jobId = await testPrint(w, printer.id);
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: null }, w.ctx)).toEqual({ sent: 0, failed: 1 });
    const job = await printing.getPrintJob(w.db, jobId);
    expect(job.status).toBe("FAILED");
    expect(job.lastError).toMatch(/n'imprime pas en local/);
  });

  it("never touches a QZ job, and QZ jobs are not claimed as local ones", async () => {
    const w = await makeWorld();
    const qzJob = await testPrint(w, w.printer.id);

    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => undefined }, w.ctx)).toEqual({ sent: 0, failed: 0 });
    expect((await printing.getPrintJob(w.db, qzJob)).status).toBe("QUEUED");
    expect(await printing.hasQueuedJobs(w.db, { stationId: w.station.id, adapter: "QZ_TRAY" })).toBe(true);
    expect(await printing.hasQueuedJobs(w.db, { stationId: w.station.id, adapter: "CUPS_LOCAL" })).toBe(false);
    // The browser agent claims it the usual way.
    expect((await printing.claimNextPrintJob(w.db, { stationId: w.station.id }))?.id).toBe(qzJob);
  });

  it("another station's jobs are not printed", async () => {
    const w = await makeWorld();
    const printer = await cupsPrinter(w);
    await testPrint(w, printer.id);
    expect(await printing.runLocalPrintJobs(w.db, { stationId: w.station2.id, send: async () => undefined }, w.ctx2)).toEqual({ sent: 0, failed: 0 });
  });

  it("a CUPS printer needs a queue name; a manual printer does not", async () => {
    const w = await makeWorld();
    await expect(printing.createPrinter(w.db, { siteId: w.site.id, name: "Sans file", adapter: "CUPS_LOCAL", mediaWidthMm: 50, mediaHeightMm: 30 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(printing.updatePrinter(w.db, w.printer.id, { adapter: "CUPS_LOCAL", systemName: "" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const manual = await printing.createPrinter(w.db, { siteId: w.site.id, name: "PDF", adapter: "PDF_MANUAL", mediaWidthMm: 50, mediaHeightMm: 30 });
    expect(manual.adapter).toBe("PDF_MANUAL");
  });
});
