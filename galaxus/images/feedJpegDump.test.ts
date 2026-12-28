import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { toGalaxusJpegUrl } from "./feedJpeg";

/**
 * The product file Galaxus receives every day is written by a shell script straight from the database, not by the
 * TypeScript exporter: on 2026-12-27 it left with 1.04 M WebP rows although the exporter converted them.
 */
const script = readFileSync(join(process.cwd(), "scripts/dump-galaxus-master-specs-snapshot-csv.sh"), "utf8");
const BASE = "https://solution.resell-lausanne.ch";
const pattern = (name: string) => new RegExp(new RegExp(`local ${name}='([^']+)'`).exec(script)![1], "i");
const sql = (u: string) => u.replace(pattern("tradeinn"), `${BASE}/api/feed-image/tradeinn/$1/$2/$3.jpg`).replace(pattern("twin"), "$1.jpg$3");

describe("daily product file: pictures as JPEG", () => {
  it("converts the three picture columns", () => {
    for (const c of ["MainImageUrl", "ImageUrl_1", "ImageUrl_2"]) expect(script).toContain(`$(jpeg_sql ${c}) AS`);
  });
  it("follows the same rule as toGalaxusJpegUrl", () => {
    const urls = [
      "https://www.tradeinn.com/f/14324/143248850/143248850.webp",
      "https://www.tradeinn.com/f/14324/143248850/143248850_2.webp",
      "https://www.tradeinn.com/f/a/b/c.webp",
      "https://images-1.cdn.hhv.de/items/images/generated/1000x1000/01402/1402405/1-a.webp",
      "https://www.gigasport.ch/a/b.webp?w=1000",
      "https://www.kastner-oehler.ch/a/b.webp",
      "https://titoloshop.com/wp-content/uploads/2026/08/KI4740-1.webp",
      "https://static.ftshp.digital/img/p/1/9/4/2/1/4/7/1942147-thickbox.webp",
      "https://cdn.shopify.com/s/files/1/JR4359-1.webp?v=1",
      "https://evil.example/www.gigasport.ch/a.webp",
      "https://images.stockx.com/images/x.jpg?fm=jpg",
      "",
    ];
    for (const u of urls) expect(sql(u)).toBe(toGalaxusJpegUrl(u, BASE));
    expect(sql(urls[0])).toMatch(/143248850\.jpg$/);
  });
});
