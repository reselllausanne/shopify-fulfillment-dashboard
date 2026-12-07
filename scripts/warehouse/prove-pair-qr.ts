/**
 * Proof for one pair, on the LOCAL test database: the label that is printed carries a QR that
 * decodes to the pair's registered code, a scan of that code finds ONE pair (variant, size, owner,
 * level), and a reprint gives the very same QR (identical PDF), without creating a second pair.
 *
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live?schema=public \
 *     npx tsx scripts/warehouse/prove-pair-qr.ts [labelCode-or-short-ref]   (default: the latest pair)
 *
 * What it cannot prove: paper. It decodes the QR from the rectangles of the PDF that is sent to
 * the printer (the label's vector content), at 8 px per point; the paper and the scanner stay a
 * gesture on the desk.
 */
import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from "@zxing/library";
import { PrismaClient } from "@prisma/client";
import * as printing from "../../lib/warehouse/printing";
import * as units from "../../lib/warehouse/units";
import { renderLabelsPdf } from "../../lib/warehouse/labels";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("Refus : WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale (127.0.0.1).");
  process.exit(1);
}
process.env.WAREHOUSE_MODULE_ENABLED = "true";
process.env.WAREHOUSE_WRITES_ENABLED = "true";
const db = new PrismaClient({ datasources: { db: { url } } });

const PX_PER_PT = 8;

/** Decode the QR of a label PDF by painting its filled rectangles (that is all a QR is made of). */
function decodePdfQr(pdf: Buffer): { text: string; widthMm: number; heightMm: number } {
  const raw = pdf.toString("latin1");
  const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(raw);
  if (!box) throw new Error("MediaBox introuvable");
  const W = Math.ceil(Number(box[1]) * PX_PER_PT);
  const H = Math.ceil(Number(box[2]) * PX_PER_PT);
  const luminance = new Uint8ClampedArray(W * H).fill(255);
  for (const m of raw.matchAll(/^([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re$/gm)) {
    const [x, y, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    // PDF origin is bottom-left.
    const x0 = Math.round(x * PX_PER_PT);
    const x1 = Math.round((x + w) * PX_PER_PT);
    const y0 = Math.round(H - (y + h) * PX_PER_PT);
    const y1 = Math.round(H - y * PX_PER_PT);
    for (let py = Math.max(0, y0); py < Math.min(H, y1); py += 1) for (let px = Math.max(0, x0); px < Math.min(W, x1); px += 1) luminance[py * W + px] = 0;
  }
  const result = new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminance, W, H))));
  return { text: result.getText(), widthMm: Number(box[1]) * (25.4 / 72), heightMm: Number(box[2]) * (25.4 / 72) };
}

async function main() {
  const wanted = process.argv[2];
  const rows = await db.$queryRaw<{ id: string; labelCode: string }[]>`
    SELECT "id", "labelCode" FROM "WarehouseUnit"
    WHERE ${wanted ?? null}::text IS NULL OR "labelCode" = ${wanted ?? ""} OR "id"::text LIKE ${`${wanted ?? ""}%`}
    ORDER BY "createdAt" DESC LIMIT 1`;
  if (!rows[0]) throw new Error("Aucune paire trouvée.");
  const unitId = rows[0].id;
  const before = await db.$queryRaw<{ units: number; codes: number }[]>`
    SELECT (SELECT count(*)::int FROM "WarehouseUnit") AS units, (SELECT count(*)::int FROM "WarehouseLabelCode") AS codes`;

  // 1. The label as the agent receives it for a first print.
  const payload = await printing.buildPairLabelPayload(db, unitId, false);
  const firstPdf = renderLabelsPdf([{ payload, widthMm: 50, heightMm: 30 }]);
  const first = decodePdfQr(firstPdf);
  console.log(`1. QR de l'étiquette (PDF ${first.widthMm.toFixed(1)} × ${first.heightMm.toFixed(1)} mm) : ${first.text}`);
  if (first.text !== payload.code) throw new Error("Le QR décodé ne correspond pas au code de la paire");

  // 2. Scan of that exact text.
  const scan = await units.resolveScan(db, first.text);
  if (scan.kind !== "UNIT") throw new Error(`Le scan ne retrouve pas une paire (${scan.kind})`);
  const u = scan.unit;
  console.log(`2. Scan → UNE paire : ${u.itemBrand ?? ""} ${u.itemName} · pointure ${u.itemSizeLabel} · propriétaire ${u.ownerKind === "OWN" ? "Resell Lausanne" : u.ownerName} · niveau ${u.currentLocationCode} · ${u.presence}`);
  const same = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseUnit" WHERE "labelCode" = ${first.text}`;
  if (same[0].n !== 1) throw new Error(`Le code désigne ${same[0].n} paires`);

  // 3. Reprint on the station: same code, same PDF bytes, no second pair.
  const station = (await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WarehouseStation" WHERE "siteId" = ${u.currentSiteId} AND "status" = 'ACTIVE' ORDER BY "createdAt" LIMIT 1`)[0];
  const reprint = await printing.reprintUnitLabel(db, { opKey: `proof-${Date.now()}`, unitId, stationId: station?.id ?? null, reason: "Preuve : réimpression" }, { role: "admin", operatorId: null, stationId: station?.id ?? null });
  console.log(`3. Réimpression : ${reprint.print.status}${"reason" in reprint.print ? ` (${(reprint.print as any).reason})` : ""} · code ${reprint.labelCode}`);
  if (reprint.labelCode !== first.text) throw new Error("La réimpression change le code");
  const rePayload = await printing.buildPairLabelPayload(db, unitId, true);
  const rePdf = renderLabelsPdf([{ payload: rePayload, widthMm: 50, heightMm: 30 }]);
  if (!rePdf.equals(firstPdf)) throw new Error("Le PDF réimprimé diffère du premier");
  if (decodePdfQr(rePdf).text !== first.text) throw new Error("Le QR réimprimé diffère");
  console.log(`   PDF réimprimé identique octet pour octet (${rePdf.length} octets), même QR.`);
  // The queued reprint is cancelled: the proof must not make a label come out of the desk.
  if (reprint.print.status === "QUEUED") await printing.actOnPrintJob(db, { jobId: (reprint.print as any).jobId, action: "CANCEL" });

  const after = await db.$queryRaw<{ units: number; codes: number }[]>`
    SELECT (SELECT count(*)::int FROM "WarehouseUnit") AS units, (SELECT count(*)::int FROM "WarehouseLabelCode") AS codes`;
  if (after[0].units !== before[0].units || after[0].codes !== before[0].codes) throw new Error("La réimpression a créé une paire ou un code");
  console.log(`4. Après réimpression : ${after[0].units} paire(s), ${after[0].codes} code(s) — inchangé.`);
  console.log("OK");
}

main()
  .catch((e) => {
    console.error("ÉCHEC :", e.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
