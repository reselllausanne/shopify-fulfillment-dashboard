import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { toGalaxusJpegUrl, tradeinnSourceUrl, withJpegImages } from "./feedJpeg";
import { GET } from "@/app/api/feed-image/tradeinn/[group]/[product]/[file]/route";

const BASE = "https://solution.resell-lausanne.ch";

describe("toGalaxusJpegUrl", () => {
  it("sends tradeinn pictures through our converter", () => {
    expect(toGalaxusJpegUrl("https://www.tradeinn.com/f/14324/143248850/143248850.webp", BASE)).toBe(
      `${BASE}/api/feed-image/tradeinn/14324/143248850/143248850.jpg`
    );
  });
  it("uses the .jpg twin where the shop publishes one", () => {
    expect(toGalaxusJpegUrl("https://images-1.cdn.hhv.de/items/images/generated/1000x1000/01402/1402405/1-a.webp", BASE)).toBe(
      "https://images-1.cdn.hhv.de/items/images/generated/1000x1000/01402/1402405/1-a.jpg"
    );
    expect(toGalaxusJpegUrl("https://titoloshop.com/wp-content/uploads/2026/08/KI4740-1.webp", BASE)).toMatch(/KI4740-1\.jpg$/);
    expect(toGalaxusJpegUrl("https://static.ftshp.digital/img/p/1/9/4/2/1/4/7/1942147-thickbox.webp", BASE)).toBe(
      "https://static.ftshp.digital/img/p/1/9/4/2/1/4/7/1942147-thickbox.jpg"
    );
  });
  it("leaves every other address alone", () => {
    for (const u of [
      "https://images.stockx.com/images/x.jpg?fm=jpg",
      "https://cdn.shopify.com/s/files/1/JR4359-1.webp?v=1",
      "https://www.11teamsports.com/cdn-cgi/image/format=webp,width=1400/a.png",
      "https://www.tradeinn.com/f/a/b/c.webp",
      "https://evil.example/www.gigasport.ch/a.webp",
      "",
    ])
      expect(toGalaxusJpegUrl(u, BASE)).toBe(u);
  });
});

describe("withJpegImages", () => {
  it("changes image columns only and keeps the same object when nothing changes", () => {
    const row = { ProviderKey: "NER_1", MainImageUrl: "https://www.tradeinn.com/f/1/2/2.webp", ImageUrl_1: "", ImageUrl_2: "https://a.b/c.jpg" };
    expect(withJpegImages(row, BASE)).toEqual({ ...row, MainImageUrl: `${BASE}/api/feed-image/tradeinn/1/2/2.jpg` });
    const same = { ProviderKey: "STX_1", MainImageUrl: "https://a.b/c.jpg" };
    expect(withJpegImages(same, BASE)).toBe(same);
  });
});

describe("feed image route", () => {
  afterEach(() => vi.unstubAllGlobals());
  const call = (group: string, product: string, file: string) =>
    GET(new Request("http://x/"), { params: Promise.resolve({ group, product, file }) });

  it("round-trips the address and refuses anything but digits", () => {
    expect(tradeinnSourceUrl("14324", "143248850", "143248850.jpg")).toBe("https://www.tradeinn.com/f/14324/143248850/143248850.webp");
    expect(tradeinnSourceUrl("..", "1", "1.jpg")).toBeNull();
    expect(tradeinnSourceUrl("1", "1", "1.webp")).toBeNull();
    expect(tradeinnSourceUrl("1", "1@evil", "1.jpg")).toBeNull();
  });
  it("answers a real JPEG for a WebP source", async () => {
    const webp = await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } } }).webp().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(webp), { status: 200, headers: { "content-type": "image/webp" } })));
    const res = await call("1", "2", "2.jpg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).format).toBe("jpeg");
  });
  it("never fetches a bad address and passes failures on without caching", async () => {
    const f = vi.fn(async () => new Response("no", { status: 404 }));
    vi.stubGlobal("fetch", f);
    expect((await call("x", "2", "2.jpg")).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
    const res = await call("1", "2", "2.jpg");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("converts many pictures at once without losing one", async () => {
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123456" } }).webp().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(webp), { status: 200, headers: { "content-type": "image/webp" } })));
    const all = await Promise.all(Array.from({ length: 60 }, (_, i) => call("1", String(i), `${i}.jpg`)));
    expect(all.every((r) => r.status === 200)).toBe(true);
  });
});
