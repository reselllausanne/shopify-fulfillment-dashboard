/**
 * Hands the shared US → EU size charts to the warehouse module (which may import nothing outside itself).
 * Imported for its effect by the warehouse API route, the SAV barcode alias and scripts/warehouse/backfill-size-eu.ts.
 */
import { SIZE_CHART_FILE } from "@/galaxus/kickdb/sizeCharts";
import { setSizeChartFile, type SizeChartFile } from "@/lib/warehouse/sizeEu";

setSizeChartFile(SIZE_CHART_FILE as unknown as SizeChartFile);
