import { buildQzPdfDataOptions, buildQzPixelConfigOptions, defaultPrintStationConfig, type PrintStationConfig } from "@/lib/printStation";

/**
 * QZ settings of one warehouse label job. Pure (no DOM, no QZ), so the exact options sent to QZ
 * Tray are testable and comparable with the ones of the /scan auto-print.
 *
 * Both paths build their QZ options with the same functions (`buildQzPixelConfigOptions`,
 * `buildQzPdfDataOptions`). Only the settings fed to them differed. QZ Tray's own log on the
 * Inateck PR40 shows what each combination does to the paper area:
 *
 *   size 50×30, portrait,  scaleContent, 203 dpi  → paper area 0,0:141,85     (50×30 mm, correct)
 *   size 50×30, landscape, scaleContent, 203 dpi  → paper area -56,0:141,85   (shifted, mis-framed)
 *   no size (driver paper), portrait or landscape → paper area 842×595 / 595×842 (the A4 of the queue)
 *
 * The label PDF is generated at the exact media size, landscape pages included (50×30 is wider
 * than high). With an explicit size QZ must therefore not rotate it: the page already IS the
 * label, so the orientation sent is always "portrait", whatever the printer record says. The
 * stored orientation only applies to the driver-paper path, where QZ gets no size.
 */
/** The resolution of the warehouse label printers (Inateck PR40: 203 dpi). */
export const LABEL_PRINTER_DPI = 203;

export type WarehouseJobPrinter = {
  systemName: string | null;
  mediaWidthMm: number;
  mediaHeightMm: number;
  dpi: number | null;
  orientation: string;
  marginMm: number;
  useDriverPaperSize: boolean;
};

export type WarehouseQzJob = { widthMm: number; heightMm: number; printer: WarehouseJobPrinter };

export function warehouseQzStationConfig(job: WarehouseQzJob, printerName: string): PrintStationConfig {
  const margin = Number(job.printer.marginMm) || 0;
  const driverPaper = Boolean(job.printer.useDriverPaperSize);
  return defaultPrintStationConfig({
    printerName,
    labelWidthMm: job.widthMm,
    labelHeightMm: job.heightMm,
    // Explicit size: the PDF page is already the label, never rotate it.
    orientation: driverPaper && job.printer.orientation === "landscape" ? "landscape" : "portrait",
    // Thermal label printers (Inateck PR40, Zebra, …) are 203 dpi. Without it QZ draws the label at its own
    // default density and the label comes out at the wrong size: a printer saved without dpi gets 203.
    dpi: job.printer.dpi && job.printer.dpi > 0 ? job.printer.dpi : LABEL_PRINTER_DPI,
    marginTopMm: margin,
    marginRightMm: margin,
    marginBottomMm: margin,
    marginLeftMm: margin,
    // The PDF page already has the label size: fit it to the media.
    scaleContent: true,
    useDriverPaperSize: driverPaper,
  });
}

/** The two QZ objects sent for a job: pixel config options and PDF data options. */
export function warehouseQzOptions(job: WarehouseQzJob, printerName: string): { config: Record<string, unknown>; pdf: Record<string, unknown> | undefined } {
  const cfg = warehouseQzStationConfig(job, printerName);
  return { config: buildQzPixelConfigOptions(cfg, 1), pdf: buildQzPdfDataOptions(cfg) };
}
