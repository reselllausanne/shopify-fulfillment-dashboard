/**
 * US → EU size charts. The table itself lives in one file shared with the Python Shopify pipeline:
 * portable_product_upsert/size_charts.json. Adding a brand = one entry there + a case in
 * portable_product_upsert/size_cases.json (both test suites read it). Never copy the table here.
 */
import sizeChartFile from "@/portable_product_upsert/size_charts.json";

export type SizeChartEntry = {
  brand: string;
  gender: "men" | "women" | "youth";
  sizes: {
    US: string[];
    EU: string[];
  };
};

type ChartFileEntry = { brand: string; gender: string; genderAliases?: string[]; US: string[]; EU: string[] };

export type SizeChartFile = {
  version: number;
  brandAliases: { contains?: string[]; equals?: string[]; to: string }[];
  genderAliases: Record<string, string>;
  noChartAllowList: Record<string, string>;
  charts: ChartFileEntry[];
};

export const SIZE_CHART_FILE = sizeChartFile as unknown as SizeChartFile;

const GENDERS = new Set(["men", "women", "youth"]);

export const FALLBACK_SIZE_CHARTS: SizeChartEntry[] = SIZE_CHART_FILE.charts.map((c) => {
  if (!GENDERS.has(c.gender)) throw new Error(`size_charts.json: unknown gender "${c.gender}" for ${c.brand}`);
  return { brand: c.brand, gender: c.gender as SizeChartEntry["gender"], sizes: { US: c.US, EU: c.EU } };
});
