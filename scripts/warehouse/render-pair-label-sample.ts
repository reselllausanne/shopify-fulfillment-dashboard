/**
 * Writes sample pair labels (50 x 30 mm PDF) with a depositor code, for a visual and scanner check. No database.
 *   npx tsx scripts/warehouse/render-pair-label-sample.ts <out.pdf> <CODE|-> [labelCode]
 */
import { writeFileSync } from "node:fs";
import { renderLabelsPdf, LABEL_PROFILES } from "../../lib/warehouse/labels";

const [out, code = "TON", labelCode = "800f1a00-84a5-4f89-a1a4-2ab28032e2a5-CH01"] = process.argv.slice(2);
if (!out) throw new Error("usage: render-pair-label-sample.ts <out.pdf> <CODE|-> [labelCode]");
const { widthMm, heightMm } = LABEL_PROFILES.PAIR;
const pdf = renderLabelsPdf([
  { payload: { kind: "PAIR", code: labelCode, unitId: labelCode.slice(0, 36), title: "", sizeLabel: null, styleCode: null, depositorCode: code === "-" ? null : code }, widthMm, heightMm },
]);
writeFileSync(out, pdf);
console.log(`${out} (${pdf.length} bytes)`);
