import { afterEach, describe, expect, it } from "vitest";
import { distinctiveWords, judgeSecondOpinion, secondOpinion, setSecondOpinionSearch, type WebResult } from "../gtinSecondOpinion";

const page = (title: string, link = "https://shop.example.com/p/1", snippet = ""): WebResult => ({ title, link, snippet });

describe("judgeSecondOpinion", () => {
  it("confirms when a page quoting the code carries the style code", () => {
    const r = judgeSecondOpinion("198482883300", { name: "Nike Mercurial Superfly 10 Elite FG Scary Good Pack", styleCode: "FQ1454-600", brand: "Nike" }, [
      page("Nike Zoom Mercurial Superfly 10 Elite FG FQ1454-600 ...", "https://x.example/198482883300"),
    ]);
    expect(r.verdict).toBe("CONFIRMED");
  });

  it("doubts when the pages quoting the code name another model (StockX wrong GTIN)", () => {
    const r = judgeSecondOpinion("195029044439", { name: "Sprayground Shark Central Rose DLXSV Backpack White/Black", styleCode: null, brand: "Sprayground" }, [
      page("Sprayground Shark Central Saturdays DLXSV Backpack", "https://shop.example/a", "EAN 195029044439"),
      page("Sprayground - #184 Shark Central Saturdays Backpack", "https://other.example/195029044439"),
    ]);
    expect(r.verdict).toBe("DOUBT");
    expect(r.missing).toEqual(["rose"]);
    expect(r.webTitle).toContain("Saturdays");
  });

  it("stays silent when no page quotes the code (Google noise is no evidence)", () => {
    const r = judgeSecondOpinion("196471154875", { name: "adidas Rivalry Low Putty Mauve (Women's)", styleCode: "IF6255", brand: "adidas" }, [
      page("GO Home Blue Mdf/Bone Modern Decorative Box", "https://www.target.com/p/123"),
      page("Untitled", "https://www.walmart.com/c/kp/ge"),
    ]);
    expect(r.verdict).toBe("UNVERIFIED");
  });

  it("ignores barcode directories and search engines", () => {
    const r = judgeSecondOpinion("195029044439", { name: "Sprayground Shark Central Rose DLXSV Backpack", brand: "Sprayground" }, [
      page("UPC lookup 195029044439", "https://upc.example/195029044439"),
      page("Another bag 195029044439", "https://www.google.com/search?q=195029044439"),
    ]);
    expect(r.verdict).toBe("UNVERIFIED");
  });

  it("confirms when every distinctive word is on one page, whatever the wording", () => {
    const r = judgeSecondOpinion("194432341487", { name: "Converse Run Star Hike Ox Black White Gum", styleCode: null, brand: "Converse" }, [
      page("Run Star Hike OX gum sole black", "https://shop.example/converse-194432341487"),
    ]);
    expect(r.verdict).toBe("CONFIRMED");
  });

  it("does not raise a doubt on one colour word missing from a page in another script", () => {
    const r = judgeSecondOpinion("194715055827", { name: "UGG Bailey Zip Mini Boot Chestnut (Women's)", styleCode: "1112481-CHE", brand: "UGG" }, [
      page("[アグ] ジップブーツ Bailey Zip Mini レディース", "https://www.amazon.co.jp/dp/X", "194715055827"),
    ]);
    expect(r.verdict).toBe("UNVERIFIED");
  });

  it("still doubts a page in another script that names another model", () => {
    const r = judgeSecondOpinion("197861502764", { name: "Jordan 1 Retro Low OG SP Travis Scott Velvet Brown (PS)", styleCode: "DO5442-202", brand: "Jordan" }, [
      page("Tottenham Hotspur Adult 2025/26 SS Stadium Away Jersey 2XL", "https://shop.example/197861502764"),
    ]);
    expect(r.verdict).toBe("DOUBT");
  });

  it("keeps the model words only: brand, kind, gender and plain colours do not count", () => {
    expect(distinctiveWords({ name: "Sprayground Drip Check Shark Backpack Black/Grey Checker", brand: "Sprayground" })).toEqual(["drip", "check", "shark", "checker"]);
  });
});

describe("secondOpinion", () => {
  afterEach(() => setSecondOpinionSearch(null));

  it("is UNVERIFIED / OFF without a search configured", async () => {
    setSecondOpinionSearch(null);
    expect(await secondOpinion("195029044439", { name: "x y z" })).toMatchObject({ verdict: "UNVERIFIED", search: "OFF" });
  });

  it("searches the exact code once and caches it", async () => {
    const queries: string[] = [];
    setSecondOpinionSearch(async (q) => {
      queries.push(q);
      return [page("Sprayground Shark Central Saturdays DLXSV Backpack", "https://shop.example/a", "195029044439")];
    });
    const expected = { name: "Sprayground Shark Central Rose DLXSV Backpack", brand: "Sprayground" };
    expect((await secondOpinion("195029044439", expected)).verdict).toBe("DOUBT");
    expect((await secondOpinion("195029044439", expected)).verdict).toBe("DOUBT");
    expect(queries).toEqual(['"195029044439"']);
  });

  it("never throws when the search fails", async () => {
    setSecondOpinionSearch(async () => {
      throw new Error("SerpAPI HTTP 429");
    });
    expect(await secondOpinion("195029099999", { name: "Some Model Name" })).toMatchObject({ verdict: "UNVERIFIED", search: "ERROR" });
  });
});
