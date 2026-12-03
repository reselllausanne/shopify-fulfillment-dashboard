import { afterAll, describe, expect, it } from "vitest";
import * as printing from "../printing";
import { HAS_DB, closeTestDb, expectCode, makeWorld, op, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

const cups = (w: World, name = "Inateck CUPS") =>
  printing.createPrinter(w.db, { siteId: w.site.id, name, adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30 });

/** One test label printed on the given printer from the given station: gives them a print history. */
async function printOnce(w: World, stationId: string, printerId: string) {
  const out = await printing.enqueueTestPrint(w.db, { opKey: op("tp"), stationId, printerId }, w.ctx);
  if (out.status !== "QUEUED") throw new Error("not queued");
  return out.jobId;
}

d("stations and printers can be removed, not just disabled", () => {
  it("deletes a station that never printed: its routes go, its printers stay (unused)", async () => {
    const w = await makeWorld();
    const res = await printing.removeStation(w.db, w.station2.id);
    expect(res).toMatchObject({ result: "DELETED", routesCleared: 1 });
    expect((await printing.listStations(w.db, w.site.id)).map((s) => s.id)).not.toContain(w.station2.id);
    // The printer is still there, still routed from the other station.
    const still = await printing.listPrinters(w.db, w.site.id);
    expect(still.map((p) => p.id)).toContain(w.printer.id);
    await expectCode(printing.getStation(w.db, w.station2.id), "NOT_FOUND");
  });

  it("retires a station with print history: hidden, unpaired, code never handed out again, new desks still work", async () => {
    const w = await makeWorld();
    const printer = await cups(w);
    await printOnce(w, w.station.id, printer.id);
    // The job is waiting: the station cannot go yet.
    await expectCode(printing.removeStation(w.db, w.station.id), "CONFLICT");
    await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => undefined }, w.ctx);

    const paired = await printing.pairStation(w.db, w.station.id);
    expect((await printing.authenticateStation(w.db, paired.credential))?.id).toBe(w.station.id);
    const res = await printing.removeStation(w.db, w.station.id);
    expect(res.result).toBe("RETIRED");
    expect((await printing.listStations(w.db, w.site.id)).map((s) => s.id)).not.toContain(w.station.id);
    expect(await printing.authenticateStation(w.db, paired.credential)).toBeNull();
    // Removing it twice is "not found", not a second change.
    await expectCode(printing.removeStation(w.db, w.station.id), "NOT_FOUND");

    const next = await printing.createStation(w.db, { siteId: w.site.id, name: "Poste neuf" });
    expect(next.code).not.toBe(w.station.code);
  });

  it("deleting a printer clears the routes that used it; the station then falls back to the PDF", async () => {
    const w = await makeWorld();
    const secours = await cups(w, "Secours");
    await printing.setStationRoute(w.db, { stationId: w.station.id, labelKind: "PAIR", printerId: w.printer.id, fallbackPrinterId: secours.id });

    // Secours deleted: the main route stays, only the secours disappears.
    const a = await printing.removePrinter(w.db, secours.id);
    expect(a.result).toBe("DELETED");
    const route = (await printing.getStation(w.db, w.station.id)).routes.find((r) => r.labelKind === "PAIR");
    expect(route).toMatchObject({ printerId: w.printer.id, fallbackPrinterId: null });

    // Main printer deleted: both stations lose the route.
    const b = await printing.removePrinter(w.db, w.printer.id);
    expect(b).toMatchObject({ result: "DELETED", routesCleared: 2 });
    expect((await printing.getStation(w.db, w.station.id)).routes).toHaveLength(0);
    const out = await printing.enqueueTestPrint(w.db, { opKey: op("tp"), stationId: w.station.id, printerId: w.printer.id }, w.ctx).catch((e) => e);
    expect(out).toBeInstanceOf(Error);
  });

  it("retires a printer with history under a different name, so its name can be reused", async () => {
    const w = await makeWorld();
    const printer = await cups(w, "Inateck");
    await printOnce(w, w.station.id, printer.id);
    await printing.runLocalPrintJobs(w.db, { stationId: w.station.id, send: async () => undefined }, w.ctx);
    const res = await printing.removePrinter(w.db, printer.id);
    expect(res.result).toBe("RETIRED");
    expect((await printing.listPrinters(w.db, w.site.id)).map((p) => p.name)).not.toContain("Inateck");
    const again = await cups(w, "Inateck");
    expect(again.id).not.toBe(printer.id);
  });

  it("one-step setup: station + printer + routes + pairing, and nothing left behind when it fails", async () => {
    const w = await makeWorld();
    const ok = await printing.quickSetup(w.db, {
      siteId: w.site.id,
      stationName: "Poste Mac",
      pair: true,
      printer: { siteId: w.site.id, name: "Inateck", adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30, supportedKinds: ["PAIR", "LOCATION"] },
    });
    expect(ok.credential).toBeTruthy();
    expect(ok.station.routes.map((r) => r.labelKind).sort()).toEqual(["LOCATION", "PAIR"]);
    expect((await printing.authenticateStation(w.db, ok.credential))?.id).toBe(ok.station.id);

    const stationsBefore = (await printing.listStations(w.db, w.site.id)).length;
    const printersBefore = (await printing.listPrinters(w.db, w.site.id)).length;
    // Same printer name on the same site: the printer step fails, the station created before it is taken back.
    await expectCode(
      printing.quickSetup(w.db, {
        siteId: w.site.id,
        stationName: "Poste en trop",
        printer: { siteId: w.site.id, name: "Inateck", adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30 },
      }),
      "CONFLICT"
    );
    expect((await printing.listStations(w.db, w.site.id)).length).toBe(stationsBefore);
    expect((await printing.listPrinters(w.db, w.site.id)).length).toBe(printersBefore);
  });
});
