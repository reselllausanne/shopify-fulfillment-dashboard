/**
 * Compare the Galaxus supplier portal exports ("Item management" → not sent positions / not delivered positions)
 * with our copy of the orders, and say what differs.
 *
 *   npx tsx scripts/galaxus-reconcile-positions.ts --not-sent a.csv --not-delivered b.csv [--out dir] [--live] [--archive-delivered]
 *
 * Read-only by default. With --live it writes, in our database only (nothing is sent to Galaxus):
 *   - cancelledAt + cancelReason on orders whose every line Galaxus no longer lists and that we never shipped;
 *   - with --archive-delivered, archivedAt on orders whose every line Galaxus no longer lists and that we did ship;
 *   - with --close-lines, closedAt + closedReason on each line Galaxus no longer lists that we never shipped
 *     (needs the GalaxusOrderLine.closedAt column: migration 20261209233000_galaxus_line_closed).
 * Lines already closed this way are left out of the comparison. Quantities Galaxus lowered (partial
 * cancellations) are listed, never touched.
 */
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { day, readPositions, reconcileMarkdown, reconcilePortal } from "@/lib/galaxus/portalReconcile";

function arg(name: string): string | null {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] ?? null : null;
}
const has = (name: string) => process.argv.includes(name);

async function main() {
  const notSentFile = arg("--not-sent");
  const notDeliveredFile = arg("--not-delivered");
  if (!notSentFile || !notDeliveredFile) throw new Error("--not-sent et --not-delivered sont obligatoires");
  const outDir = arg("--out") ?? process.cwd();
  const live = has("--live");
  const archiveDelivered = has("--archive-delivered");
  const closeLines = has("--close-lines");
  fs.mkdirSync(outDir, { recursive: true });

  const notSent = readPositions(fs.readFileSync(notSentFile, "utf8"), path.basename(notSentFile));
  const notDelivered = readPositions(fs.readFileSync(notDeliveredFile, "utf8"), path.basename(notDeliveredFile));
  const r = await reconcilePortal(notSent, notDelivered);
  const { rows, unknownOrders, galaxusOpenWeClosed, unknownLines, orderDateMismatch, toCancel, toArchive, mixed, stockxNoDelr } = r;
  const md = reconcileMarkdown(r).split("\n");

  fs.writeFileSync(path.join(outDir, "galaxus-reconcile-report.md"), md.join("\n"));
  fs.writeFileSync(
    path.join(outDir, "galaxus-reconcile.json"),
    JSON.stringify({ at: r.at, rows, unknownOrders, galaxusOpenWeClosed, unknownLines, orderDateMismatch, toCancel: toCancel.map((o) => o.galaxusOrderId), toArchive: toArchive.map((o) => o.galaxusOrderId), mixed: mixed.map((m) => m.galaxusOrderId), stockxNoDelr: stockxNoDelr.map((x) => x.galaxusOrderId) }, null, 1)
  );
  console.log(md.slice(0, 22).join("\n"));
  console.log(`\nRapport : ${path.join(outDir, "galaxus-reconcile-report.md")}`);

  if (!live) {
    console.log("\nLecture seule (ajouter --live pour écrire les annulations dans notre base).");
    return;
  }
  const stamp = new Date();
  console.log(`Horodatage des écritures (pour les retrouver ou les défaire) : ${stamp.toISOString()}`);
  const reason = `Fermée côté Galaxus : absente des positions ouvertes du portail (export du ${day(stamp)}).`;
  const chunks = <T>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
  let cancelled = 0;
  for (const ids of chunks(toCancel.map((o) => o.orderDbId))) {
    const r = await prisma.galaxusOrder.updateMany({ where: { id: { in: ids }, cancelledAt: null, archivedAt: null }, data: { cancelledAt: stamp, cancelReason: reason } });
    cancelled += r.count;
  }
  console.log(`Annulées chez nous : ${cancelled}/${toCancel.length}`);
  if (archiveDelivered) {
    let archived = 0;
    for (const ids of chunks(toArchive.map((o) => o.orderDbId))) {
      const r = await prisma.galaxusOrder.updateMany({ where: { id: { in: ids }, cancelledAt: null, archivedAt: null }, data: { archivedAt: stamp } });
      archived += r.count;
    }
    console.log(`Archivées chez nous : ${archived}/${toArchive.length}`);
  }
  if (closeLines) {
    // Lines in orders that stay open (other lines delivered or still expected): closed one by one.
    const lineIds = rows.filter((r) => r.verdict === "CLOSED_NEVER_SHIPPED" && !toCancel.some((o) => o.galaxusOrderId === r.galaxusOrderId)).map((r) => r.lineId);
    let closed = 0;
    try {
      for (const ids of chunks(lineIds)) {
        const r = await prisma.galaxusOrderLine.updateMany({ where: { id: { in: ids }, closedAt: null }, data: { closedAt: stamp, closedReason: reason } });
        closed += r.count;
      }
      console.log(`Lignes fermées chez nous : ${closed}/${lineIds.length}`);
    } catch (e: any) {
      console.log(`Lignes non fermées (${lineIds.length}) : ${String(e?.message ?? e).split("\n")[0]} — la colonne closedAt manque sans doute (migration à passer).`);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
