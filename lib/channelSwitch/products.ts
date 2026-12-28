import type { Channel } from "./blocks";

/**
 * Products as the page « Où c'est en vente » shows them: the barcodes of the shelf put together by product, and for
 * each channel whether the product is sold there now and, if not, why. PURE.
 */
export type ShelfRow = {
  gtinKey: string;
  /** Every barcode this size answers to (EU and US codes of one size), its own first. */
  keys: string[];
  name: string;
  owners: { owner: string; pairs: number }[];
  styleCode: string | null;
  imageUrl: string | null;
  /** The page that carries this barcode. */
  pageId: string | null;
  /** Why no pair of this size can sell now, in plain words; null when one can. */
  notFree: string | null;
  /** KickDBProduct.id, when exactly one product carries this barcode. */
  kickdbId: string | null;
};

export type Product = {
  /** « G:<barcode> » (on the shelf), « K:<KickDBProduct.id> » (catalogue) or « B:<block id> » (taken off, not on the shelf). */
  key: string;
  name: string;
  styleCode: string | null;
  imageUrl: string | null;
  pairs: number;
  owners: { owner: string; pairs: number }[];
  /** The sizes on the shelf, each with every barcode it answers to. Empty for a product we do not hold. */
  sizes: { keys: string[]; notFree: string | null }[];
  /** Every barcode known of it. */
  gtinKeys: string[];
  pageIds: string[];
  kickdbIds: string[];
};

/** ON: sold there now. OFF: taken off by hand. MOVING: asked, the channel is being told. NOT: allowed, but not sold there. */
export type ChannelState = { state: "ON" | "OFF" | "MOVING" | "NOT"; allowed: boolean; text: string; url?: string; /** On sale, but part of our stock is not. */ partial?: boolean };
export type ProductView = Product & { channels: Record<Channel, ChannelState> };

const styleKey = (s: string | null) => {
  const v = String(s ?? "").toUpperCase().replace(/\s+/g, "");
  return v.length >= 5 ? v : null;
};

/** One product = one page of the site, one StockX product, one style code: any of them ties two barcodes together. */
export function groupProducts(rows: ShelfRow[]): Product[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const tie = (a: string, b: string) => parent.set(find(a), find(b));
  for (const r of rows) {
    const me = `G:${r.gtinKey}`;
    const style = styleKey(r.styleCode);
    const ties = [r.pageId && `P:${r.pageId}`, r.kickdbId && `K:${r.kickdbId}`, style && `S:${style}`].filter(Boolean) as string[];
    // Nothing known of it: the name is all there is.
    for (const t of ties.length ? ties : [`N:${r.name.trim().toLowerCase()}`]) tie(me, t);
  }
  const groups = new Map<string, ShelfRow[]>();
  for (const r of rows) {
    const root = find(`G:${r.gtinKey}`);
    (groups.get(root) ?? groups.set(root, []).get(root)!).push(r);
  }
  return [...groups.values()]
    .map((g) => {
      const sorted = [...g].sort((a, b) => a.gtinKey.localeCompare(b.gtinKey));
      const owners = new Map<string, number>();
      for (const r of g) for (const o of r.owners) owners.set(o.owner, (owners.get(o.owner) ?? 0) + o.pairs);
      const uniq = (v: (string | null)[]) => [...new Set(v.filter((x): x is string => Boolean(x)))];
      return {
        key: `G:${sorted[0].gtinKey}`,
        name: sorted[0].name,
        styleCode: uniq(sorted.map((r) => r.styleCode)).sort((a, b) => a.length - b.length)[0] ?? null,
        imageUrl: sorted.find((r) => r.imageUrl)?.imageUrl ?? null,
        pairs: g.reduce((n, r) => n + r.owners.reduce((m, o) => m + o.pairs, 0), 0),
        owners: [...owners].map(([owner, pairs]) => ({ owner, pairs })).sort((a, b) => b.pairs - a.pairs),
        sizes: sorted.map((r) => ({ keys: r.keys, notFree: r.notFree })),
        gtinKeys: uniq(sorted.flatMap((r) => r.keys)),
        pageIds: uniq(sorted.map((r) => r.pageId)),
        kickdbIds: uniq(sorted.map((r) => r.kickdbId)),
      };
    })
    .sort((a, b) => b.pairs - a.pairs || a.name.localeCompare(b.name));
}

export type BlockFacts = { inForce: boolean; told: boolean; at: string; by: string | null; error: string | null } | null;

const sizes = (n: number) => `${n} taille${n > 1 ? "s" : ""}`;
const day = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
/** The reason most sizes share. */
export const mainReason = (reasons: string[]): string | null => {
  const counts = new Map<string, number>();
  for (const r of reasons) if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/**
 * Galaxus and Decathlon. `live` = sizes with a quantity in what the channel was last sent, out of `total` (0 = we hold
 * none); `leftover` = a size of the product still goes out while it should not; `notOurs` = why none of our pairs can
 * sell, when it is so (what is on sale is then the StockX offer).
 */
export function marketState(input: { block: BlockFacts; live: number; total: number; leftover: boolean; notOurs?: string | null; reasons: string[]; none: string }): ChannelState {
  const { block, live, total } = input;
  if (block?.inForce) {
    if (block.told && !input.leftover) return { state: "OFF", allowed: false, text: `Retiré le ${day(block.at)}` };
    return { state: "MOVING", allowed: false, text: block.error ? `Retrait pas encore passé : ${block.error}` : "Retrait en cours, quelques minutes" };
  }
  if (live > 0 && input.notOurs) return { state: "ON", allowed: true, partial: true, text: `En vente par StockX, pas nos paires : ${input.notOurs}` };
  if (live > 0) return { state: "ON", allowed: true, text: total > live ? `En vente, ${live} sur ${sizes(total)}` : `En vente, ${sizes(live)}` };
  if (block && !block.told) return { state: "MOVING", allowed: true, text: block.error ? `Remise en vente pas encore passée : ${block.error}` : "Remise en vente en cours, quelques minutes" };
  return { state: "NOT", allowed: true, text: `Pas en vente : ${input.notOurs ?? mainReason(input.reasons) ?? input.none}` };
}

export type PageFacts = { id: string; status: string; url: string | null };

/** The site: what Shopify says of the page is the answer, the block only says who did it. `without` = sizes with a free pair and no page. */
export function siteState(input: { block: BlockFacts; pages: PageFacts[]; without: number; notOurs?: string | null; reasons: string[] }): ChannelState {
  const { pages, block } = input;
  const reason = mainReason(input.reasons);
  const on = pages.find((p) => p.status === "ACTIVE" && p.url);
  if (on) {
    const text = input.notOurs ? `En vente par StockX, pas nos paires : ${input.notOurs}` : input.without ? `En vente, sauf ${sizes(input.without)} : ${reason ?? "taille absente de la page"}` : "En vente";
    return { state: "ON", allowed: true, url: on.url!, text, ...(text === "En vente" ? {} : { partial: true }) };
  }
  if (pages.some((p) => p.status === "ACTIVE")) return { state: "NOT", allowed: true, text: "Pas en vente : page active mais pas publiée sur la boutique" };
  if (block?.inForce) return { state: "OFF", allowed: false, text: `Retiré le ${day(block.at)}` };
  if (pages.some((p) => p.status === "DRAFT")) return { state: "OFF", allowed: false, text: "Page en brouillon" };
  if (pages.length) return { state: "NOT", allowed: true, text: "Pas en vente : page archivée ou supprimée dans Shopify" };
  return { state: "NOT", allowed: true, text: `Pas de page : ${input.notOurs ?? reason ?? "aucune page sur le site"}` };
}
