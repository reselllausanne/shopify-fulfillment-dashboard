import { describe, expect, it } from "vitest";
import { cleanRetailName, fetchableShopUrl, variantForGtin, variantsFromProductHtml } from "./warehouseProductPage";

const html = `
<script type="application/ld+json">
[{
  "@type": "ProductGroup",
  "name": "Šortky Nike  Dri-FIT Park III",
  "productID": "hv8291-100",
  "brand": {"name": "Nike"},
  "color": "white",
  "image": ["https://i1.t4s.cz/products/hv8291-100/nike-dri-fit-park-iii-1067133-hv8291-1001.png"],
  "hasVariant": [
    {"@type": "Product", "gtin": "198488483238", "sku": "198488483238", "name": "Šortky Nike  Dri-FIT Park III",
     "offers": {"url": "https://11teamsports.sk/p/nike-park-iii-short-hv8291-100?size=m"}},
    {"@type": "Product", "gtin": "198488491332", "sku": "198488491332", "name": "Šortky Nike  Dri-FIT Park III",
     "offers": {"url": "https://11teamsports.sk/p/nike-park-iii-short-hv8291-100?size=l"}}
  ]
}]
</script>`;

describe("warehouseProductPage", () => {
  it("reads the scanned size, photo and a clean name from a shop ProductGroup", () => {
    expect(variantForGtin(html, "198488483238")).toMatchObject({
      gtin: "198488483238",
      name: "Nike Dri-FIT Park III White",
      brand: "Nike",
      styleCode: "HV8291-100",
      colorway: "White",
      sizeLabel: "M",
      imageUrl: "https://i1.t4s.cz/products/hv8291-100/nike-dri-fit-park-iii-1067133-hv8291-1001.png",
    });
    expect(variantForGtin(html, "198488491332")?.sizeLabel).toBe("L");
    expect(variantsFromProductHtml(html)).toHaveLength(2);
  });

  it("strips the Slovak shop title", () => {
    expect(cleanRetailName("Šortky Nike Dri-FIT Park III hv8291-100 Veľkosť M", "Nike", "White")).toBe(
      "Nike Dri-FIT Park III White"
    );
  });

  it("opens the .sk shop when Google named the Cloudflare .ie page", () => {
    expect(fetchableShopUrl("https://11teamsports.ie/p/nike-park-iii-short-hv8291-100")).toBe(
      "https://11teamsports.sk/p/nike-park-iii-short-hv8291-100"
    );
  });
});
