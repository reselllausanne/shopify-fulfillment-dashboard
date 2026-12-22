/**
 * Writes a generated page to Shopify: French body, German and English translations,
 * Google title and description, alt text of every picture, and the facts that were
 * missing on the product (style code, release date, colourway, model, country, material).
 *
 * Before the first write the previous texts are saved to a file, one per product,
 * and `restorePage` puts them back. A product whose name changed since its facts
 * were built is left alone.
 */
import fs from "node:fs";
import path from "node:path";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import type { ProductFacts } from "./facts";
import { CONTENT_MODEL, CONTENT_PROMPT_VERSION, type GeneratedContent } from "./generate";
import { imageAlt, renderPage, type Lang } from "./render";

/** Shopify points left untouched for the price and stock jobs that share the same budget. */
const RESERVE_POINTS = Number(process.env.PRODUCT_CONTENT_SHOPIFY_RESERVE ?? 1000);
const OTHER_LANGS: Lang[] = ["de", "en"];
const PRODUCT_KEYS = ["body_html", "meta_title", "meta_description"] as const;
/** Marks a product whose texts come from this generator, so other jobs do not rewrite them. */
export const VERSION_METAFIELD = { namespace: "custom", key: "content_version" };

type Translation = { key: string; value: string | null };
type Metafield = { value: string | null } | null;
export type PageState = {
  id: string;
  handle: string;
  title: string;
  descriptionHtml: string;
  seo: { title: string | null; description: string | null };
  media: { nodes: Array<{ id: string; alt: string | null; mediaContentType: string }> };
  version: Metafield;
  material: Metafield;
  model: Metafield;
  colorway: Metafield;
  styleCode: Metafield;
  releaseDate: Metafield;
  country: Metafield;
  de: Translation[];
  en: Translation[];
};
export type PageBackup = { savedAt: string; product: PageState; heroImage: { id: string; de: Translation[]; en: Translation[] } | null };

const mf = (alias: string, key: string) => `${alias}: metafield(namespace: "custom", key: "${key}") { value }`;
const STATE_QUERY = `query ContentState($id: ID!) {
  product(id: $id) {
    id handle title descriptionHtml
    seo { title description }
    media(first: 100) { nodes { id alt mediaContentType } }
    ${mf("version", VERSION_METAFIELD.key)}
    ${mf("material", "upper_material")}
    ${mf("model", "model")}
    ${mf("colorway", "colorway")}
    ${mf("styleCode", "style_code")}
    ${mf("releaseDate", "release_date")}
    ${mf("country", "country_of_manufacture")}
    de: translations(locale: "de") { key value }
    en: translations(locale: "en") { key value }
  }
}`;

const RESOURCES_QUERY = `query ContentDigests($ids: [ID!]!) {
  translatableResourcesByIds(first: 5, resourceIds: $ids) {
    nodes {
      resourceId
      translatableContent { key digest }
      de: translations(locale: "de") { key value }
      en: translations(locale: "en") { key value }
    }
  }
}`;

type UserError = { field?: string[] | null; message: string };
type Resource = { resourceId: string; translatableContent: Array<{ key: string; digest: string | null }>; de: Translation[]; en: Translation[] };

async function call<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await shopifyGraphQL<T>(query, variables, { reservePoints: RESERVE_POINTS });
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; ").slice(0, 400));
  return res.data;
}

function userErrors(data: Record<string, { userErrors?: UserError[] } | null>): string[] {
  return Object.entries(data).flatMap(([name, part]) => (part?.userErrors ?? []).map((e) => `${name}: ${e.message}`));
}

export async function readPageState(productId: string): Promise<PageState | null> {
  const data = await call<{ product: PageState | null }>(STATE_QUERY, { id: productId });
  return data.product;
}

async function readResources(ids: string[]): Promise<Map<string, Resource>> {
  const data = await call<{ translatableResourcesByIds: { nodes: Resource[] } }>(RESOURCES_QUERY, { ids });
  return new Map(data.translatableResourcesByIds.nodes.map((n) => [n.resourceId, n]));
}

const images = (state: PageState) => state.media.nodes.filter((m) => m.mediaContentType === "IMAGE");
const backupFile = (dir: string, productId: string) => path.join(dir, `${productId.split("/").pop()}.json`);

export function readBackup(dir: string, productId: string): PageBackup | null {
  const file = backupFile(dir, productId);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as PageBackup) : null;
}

/** Saves the texts as they are now. An existing backup is the original and is never replaced. */
async function saveBackup(dir: string, state: PageState): Promise<void> {
  const file = backupFile(dir, state.id);
  if (fs.existsSync(file)) return;
  const hero = images(state)[0];
  const heroResource = hero ? (await readResources([hero.id])).get(hero.id) : undefined;
  const backup: PageBackup = {
    savedAt: new Date().toISOString(),
    product: state,
    heroImage: hero ? { id: hero.id, de: heroResource?.de ?? [], en: heroResource?.en ?? [] } : null,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(backup, null, 1), { flag: "wx" });
}

function missingFacts(state: PageState, f: ProductFacts, c: GeneratedContent) {
  const text = (key: string, current: Metafield, value: string | null, type = "single_line_text_field") =>
    !current?.value && value ? [{ ownerId: state.id, namespace: "custom", key, type, value }] : [];
  return [
    ...text("model", state.model, f.model),
    ...text("colorway", state.colorway, f.colorway),
    ...text("style_code", state.styleCode, f.styleCode),
    ...text("release_date", state.releaseDate, f.releaseDate, "date"),
    ...text("country_of_manufacture", state.country, f.countryOfManufacture),
    ...text("upper_material", state.material, c.upper_material?.trim() || null),
  ];
}

function digestOf(resource: Resource | undefined, key: string): string | null {
  return resource?.translatableContent.find((t) => t.key === key)?.digest ?? null;
}

export type WriteResult = { status: "written" | "unchanged" | "skipped" | "failed"; detail?: string };

export async function writePage(
  f: ProductFacts,
  c: GeneratedContent,
  opts: { backupDir: string; force?: boolean }
): Promise<WriteResult> {
  const state = await readPageState(f.shopifyId);
  if (!state) return { status: "skipped", detail: "product no longer exists" };
  if (state.title.trim() !== f.title) return { status: "skipped", detail: `product renamed to "${state.title}" since the text was written` };

  const version = `${CONTENT_PROMPT_VERSION}|${CONTENT_MODEL}`;
  const fr = renderPage(f, c, "fr");
  if (!opts.force && state.version?.value === version && state.descriptionHtml === fr.descriptionHtml) return { status: "unchanged" };
  // A page written by another model or prompt is kept: a cheaper pass never replaces a better one.
  if (!opts.force && state.version?.value && state.version.value !== version) return { status: "skipped", detail: `already written (${state.version.value})` };

  await saveBackup(opts.backupDir, state);

  const pics = images(state);
  const files = pics
    .map((m, i) => ({ id: m.id, alt: imageAlt(f, c.fr, i, pics.length) }))
    .filter((file, i) => file.alt !== (pics[i]!.alt ?? ""));
  const metafields = [
    { ownerId: state.id, ...VERSION_METAFIELD, type: "single_line_text_field", value: version },
    ...missingFacts(state, f, c),
  ];
  const written = await call<Record<string, { userErrors?: UserError[] } | null>>(
    `mutation ContentWrite($product: ProductUpdateInput!, $metafields: [MetafieldsSetInput!]!${files.length ? ", $files: [FileUpdateInput!]!" : ""}) {
      productUpdate(product: $product) { userErrors { field message } }
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
      ${files.length ? "fileUpdate(files: $files) { userErrors { field message } }" : ""}
    }`,
    {
      product: { id: state.id, descriptionHtml: fr.descriptionHtml, seo: { title: fr.seoTitle, description: fr.metaDescription } },
      metafields,
      ...(files.length ? { files } : {}),
    }
  );
  const writeErrors = userErrors(written);
  if (writeErrors.length) return { status: "failed", detail: writeErrors.join("; ").slice(0, 400) };

  const hero = pics[0];
  const resources = await readResources(hero ? [state.id, hero.id] : [state.id]);
  const product = resources.get(state.id);
  if (!digestOf(product, "body_html")) return { status: "failed", detail: "French text written, but Shopify gives no digest for the body: translations not written" };
  // A Google title equal to the product name is not stored by Shopify, so it has nothing to translate.
  const productTranslations = OTHER_LANGS.flatMap((lang) => {
    const page = renderPage(f, c, lang);
    const values = { body_html: page.descriptionHtml, meta_title: page.seoTitle, meta_description: page.metaDescription };
    return PRODUCT_KEYS.map((key) => ({ locale: lang, key, value: values[key], translatableContentDigest: digestOf(product, key) }));
  }).filter((t) => t.translatableContentDigest);
  const heroDigest = hero ? digestOf(resources.get(hero.id), "alt") : null;
  const heroTranslations = hero && heroDigest
    ? OTHER_LANGS.map((lang) => ({ locale: lang, key: "alt", value: imageAlt(f, c[lang], 0, pics.length), translatableContentDigest: heroDigest }))
    : [];
  const translated = await call<Record<string, { userErrors?: UserError[] } | null>>(
    `mutation ContentTranslate($pid: ID!, $pt: [TranslationInput!]!${heroTranslations.length ? ", $mid: ID!, $mt: [TranslationInput!]!" : ""}) {
      product: translationsRegister(resourceId: $pid, translations: $pt) { userErrors { field message } }
      ${heroTranslations.length ? "image: translationsRegister(resourceId: $mid, translations: $mt) { userErrors { field message } }" : ""}
    }`,
    { pid: state.id, pt: productTranslations, ...(heroTranslations.length ? { mid: hero!.id, mt: heroTranslations } : {}) }
  );
  const translateErrors = userErrors(translated);
  if (translateErrors.length) return { status: "failed", detail: `French text written; ${translateErrors.join("; ").slice(0, 400)}` };
  return { status: "written" };
}

/**
 * Puts back the texts saved before the first write: French body, Google title and
 * description, alt texts, German and English translations. Facts added to the product
 * (style code, release date…) stay: they are data, not text.
 */
export async function restorePage(backup: PageBackup): Promise<WriteResult> {
  const old = backup.product;
  const state = await readPageState(old.id);
  if (!state) return { status: "skipped", detail: "product no longer exists" };

  const oldAlt = new Map(old.media.nodes.map((m) => [m.id, m.alt ?? ""]));
  const files = images(state)
    .filter((m) => oldAlt.has(m.id) && oldAlt.get(m.id) !== (m.alt ?? ""))
    .map((m) => ({ id: m.id, alt: oldAlt.get(m.id)! }));
  const restored = await call<Record<string, { userErrors?: UserError[] } | null>>(
    `mutation ContentRestore($product: ProductUpdateInput!, $marker: [MetafieldIdentifierInput!]!${files.length ? ", $files: [FileUpdateInput!]!" : ""}) {
      productUpdate(product: $product) { userErrors { field message } }
      metafieldsDelete(metafields: $marker) { userErrors { field message } }
      ${files.length ? "fileUpdate(files: $files) { userErrors { field message } }" : ""}
    }`,
    {
      product: { id: old.id, descriptionHtml: old.descriptionHtml, seo: { title: old.seo.title ?? "", description: old.seo.description ?? "" } },
      marker: [{ ownerId: old.id, ...VERSION_METAFIELD }],
      ...(files.length ? { files } : {}),
    }
  );
  const errors = userErrors(restored);
  if (errors.length) return { status: "failed", detail: errors.join("; ").slice(0, 400) };

  const hero = backup.heroImage;
  const resources = await readResources(hero ? [old.id, hero.id] : [old.id]);
  const plan = [
    { id: old.id, keys: [...PRODUCT_KEYS] as string[], before: { de: old.de, en: old.en } },
    ...(hero ? [{ id: hero.id, keys: ["alt"], before: { de: hero.de, en: hero.en } }] : []),
  ];
  for (const item of plan) {
    const resource = resources.get(item.id);
    const register: Array<{ locale: string; key: string; value: string; translatableContentDigest: string }> = [];
    for (const lang of OTHER_LANGS) {
      const remove: string[] = [];
      for (const key of item.keys) {
        const value = item.before[lang as "de" | "en"].find((t) => t.key === key)?.value;
        const digest = digestOf(resource, key);
        if (value && digest) register.push({ locale: lang, key, value, translatableContentDigest: digest });
        else remove.push(key);
      }
      if (remove.length) {
        const removed = await call<Record<string, { userErrors?: UserError[] } | null>>(
          `mutation ContentUntranslate($id: ID!, $keys: [String!]!, $locales: [String!]!) {
            translationsRemove(resourceId: $id, translationKeys: $keys, locales: $locales) { userErrors { field message } }
          }`,
          { id: item.id, keys: remove, locales: [lang] }
        );
        errors.push(...userErrors(removed));
      }
    }
    if (register.length) {
      const registered = await call<Record<string, { userErrors?: UserError[] } | null>>(
        `mutation ContentRetranslate($id: ID!, $t: [TranslationInput!]!) {
          translationsRegister(resourceId: $id, translations: $t) { userErrors { field message } }
        }`,
        { id: item.id, t: register }
      );
      errors.push(...userErrors(registered));
    }
  }
  return errors.length ? { status: "failed", detail: errors.join("; ").slice(0, 400) } : { status: "written" };
}
