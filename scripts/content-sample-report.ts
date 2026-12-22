/**
 * Builds the review page for a content dry run: index.html + data.json in --out.
 *
 *   npx tsx scripts/content-sample-report.ts --in out-dir/results.json --out out-dir/report --catalog 139593
 */
import fs from "node:fs";
import path from "node:path";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
}

// Claude Opus 5.5 list prices, USD per million tokens.
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

const rows = JSON.parse(fs.readFileSync(arg("in"), "utf8")) as any[];
const outDir = arg("out");
const catalog = Number(arg("catalog", "139593"));
fs.mkdirSync(outDir, { recursive: true });

const usd = rows.reduce(
  (sum, r) =>
    sum +
    (r.usage.inputTokens * PRICE.input + r.usage.outputTokens * PRICE.output + r.usage.cacheReadTokens * PRICE.cacheRead + r.usage.cacheWriteTokens * PRICE.cacheWrite) / 1e6,
  0
);
const perProduct = usd / Math.max(1, rows.length);
const summary = {
  products: rows.length,
  ok: rows.filter((r) => r.status === "ok").length,
  review: rows.filter((r) => r.status !== "ok").length,
  secondAttempts: rows.filter((r) => r.attempts > 1).length,
  withGoat: rows.filter((r) => r.facts.sources.goat).length,
  withSourceText: rows.filter((r) => r.facts.sourceTexts.stockx || r.facts.sourceTexts.goat).length,
  withMaterial: rows.filter((r) => r.content?.upper_material).length,
  hadGerman: rows.filter((r) => r.before.hasDe).length,
  usdPerProduct: perProduct,
  usdCatalog: perProduct * catalog,
  usdCatalogBatch: (perProduct * catalog) / 2,
  catalog,
};

const data = rows
  .sort((a, b) => Number(a.status === "ok") - Number(b.status === "ok") || a.title.localeCompare(b.title))
  .map((r) => ({
    handle: r.handle,
    title: r.title,
    brand: r.facts.brand,
    kind: r.facts.kind,
    status: r.status,
    attempts: r.attempts,
    problems: r.problems,
    goat: r.facts.sources.goat,
    stockx: r.facts.sources.stockx,
    sourceText: Boolean(r.facts.sourceTexts.stockx || r.facts.sourceTexts.goat),
    before: r.before,
    pages: r.pages,
  }));
fs.writeFileSync(path.join(outDir, "data.json"), "[\n" + data.map((d) => JSON.stringify(d)).join(",\n") + "\n]\n");

const fmt = (n: number, d = 0) => n.toLocaleString("fr-CH", { minimumFractionDigits: d, maximumFractionDigits: d });
const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test des fiches produit générées</title>
<meta name="claude:search" content="Page de relecture d'un test de génération de fiches produit pour une boutique de sneakers. Pour chaque produit, elle montre le texte actuel à côté du nouveau texte en français, allemand et anglais, avec le titre Google, la description Google, le texte de l'image et les questions-réponses. Des boutons filtrent les fiches à revoir et changent de langue. Comparatif avant/après, audit de contenu SEO.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root {
  /* Layout: summary strip, sticky controls, then one two-column sheet per product (current | generated). */
  --paper: #f3f5f7; --sheet: #ffffff; --ink: #151a21; --muted: #5b6673; --line: #d9dfe6;
  --accent: #0b5cab; --ok: #1d7a4c; --warn: #b4540a;
  --display: "Bricolage Grotesque", "Helvetica Neue", Arial, sans-serif;
  --body: "IBM Plex Sans", "Helvetica Neue", Arial, sans-serif;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --paper: #12161b; --sheet: #1a2027; --ink: #e8ecf1; --muted: #9aa6b3; --line: #2c3540; --accent: #6db1f5; --ok: #5fc592; --warn: #f0a35a; color-scheme: dark; } }
:root[data-theme="dark"] {
  --paper: #12161b; --sheet: #1a2027; --ink: #e8ecf1; --muted: #9aa6b3; --line: #2c3540; --accent: #6db1f5; --ok: #5fc592; --warn: #f0a35a; color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.55 var(--body); }
main { max-width: 1180px; margin: 0 auto; padding: 28px 16px 64px; display: grid; gap: 20px; }
h1 { font: 600 30px/1.15 var(--display); margin: 0; text-wrap: balance; }
.lede { color: var(--muted); max-width: 68ch; margin: 6px 0 0; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
.tile { background: var(--sheet); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; }
.tile b { display: block; font: 600 26px/1.1 var(--display); font-variant-numeric: tabular-nums; }
.tile span { color: var(--muted); font-size: 13px; }
.bar { position: sticky; top: 0; z-index: 2; background: var(--paper); padding: 10px 0; display: flex; flex-wrap: wrap; gap: 8px 20px; align-items: center; border-bottom: 1px solid var(--line); }
.group { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.group > span { color: var(--muted); font-size: 13px; }
button { font: 500 14px var(--body); color: var(--ink); background: var(--sheet); border: 1px solid var(--line); border-radius: 999px; padding: 6px 14px; cursor: pointer; }
button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.card { background: var(--sheet); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.card[hidden] { display: none; }
.head { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: baseline; padding: 14px 18px; border-bottom: 1px solid var(--line); }
.head h2 { font: 600 18px/1.25 var(--display); margin: 0; flex: 1 1 320px; }
.pill { font-size: 12px; font-weight: 600; border-radius: 999px; padding: 2px 10px; border: 1px solid currentColor; white-space: nowrap; }
.pill.ok { color: var(--ok); } .pill.warn { color: var(--warn); } .pill.info { color: var(--muted); }
.cols { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
.col { padding: 16px 18px; min-width: 0; }
.col + .col { border-left: 1px solid var(--line); }
.col h3 { font: 600 12px var(--body); letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 0 0 10px; }
.field { margin: 0 0 12px; } .field small { display: block; color: var(--muted); font-size: 12px; }
.serp { border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px; margin-bottom: 14px; }
.serp b { color: var(--accent); font-weight: 600; display: block; } .serp p { margin: 2px 0 0; color: var(--muted); font-size: 14px; }
.desc p { margin: 0 0 10px; max-width: 68ch; } .desc ul { margin: 0 0 10px; padding-left: 18px; }
.old { color: var(--muted); max-width: 60ch; overflow-wrap: anywhere; }
.faq dt { font-weight: 600; margin-top: 8px; } .faq dd { margin: 2px 0 0; color: var(--muted); max-width: 68ch; }
.problems { margin: 0; padding: 10px 18px 10px 36px; border-bottom: 1px solid var(--line); color: var(--warn); font-size: 14px; }
@media (max-width: 760px) { .cols { grid-template-columns: 1fr; } .col + .col { border-left: 0; border-top: 1px solid var(--line); } }
</style>
</head>
<body>
<main>
  <header>
    <h1>Test des fiches produit générées</h1>
    <p class="lede">${summary.products} produits en stock, réécrits à partir des faits (StockX, GOAT, photo). Rien n'a été modifié sur le site. À gauche le texte actuel, à droite le nouveau.</p>
  </header>
  <section class="tiles" aria-label="Résumé">
    <div class="tile"><b>${summary.ok} / ${summary.products}</b><span>fiches qui passent tous les contrôles</span></div>
    <div class="tile"><b>${summary.review}</b><span>fiches non écrites ou refusées, laissées telles quelles</span></div>
    <div class="tile"><b>${summary.hadGerman} → ${summary.products}</b><span>fiches avec un texte allemand</span></div>
    <div class="tile"><b>${summary.withMaterial}</b><span>fiches où la matière est identifiée</span></div>
    <div class="tile"><b>${fmt(perProduct, 3)} $</b><span>coût Claude par fiche, les 3 langues</span></div>
    <div class="tile"><b>${fmt(Math.round(summary.usdCatalogBatch / 100) * 100)} $</b><span>estimation pour ${fmt(catalog)} fiches, en traitement par lots</span></div>
  </section>
  <div class="bar">
    <div class="group" id="langs"><span>Langue</span>
      <button data-lang="fr" aria-pressed="true">Français</button><button data-lang="de" aria-pressed="false">Allemand</button><button data-lang="en" aria-pressed="false">Anglais</button></div>
    <div class="group" id="filters"><span>Afficher</span>
      <button data-filter="all" aria-pressed="true">Toutes</button><button data-filter="review" aria-pressed="false">À revoir</button><button data-filter="shoe" aria-pressed="false">Chaussures</button><button data-filter="clothing" aria-pressed="false">Vêtements</button><button data-filter="other" aria-pressed="false">Autres</button></div>
  </div>
  <div id="list"></div>
</main>
<script type="module">
const rows = await (await fetch("data.json")).json();
const list = document.getElementById("list");
list.style.display = "grid"; list.style.gap = "16px";
let lang = "fr", filter = "all";
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const field = (label, value) => { const d = el("div", "field"); d.append(el("small", "", label), el("div", "", value)); return d; };

function card(r) {
  const c = el("article", "card"); c.dataset.kind = r.kind; c.dataset.status = r.status;
  const head = el("div", "head"); head.append(el("h2", "", r.title));
  head.append(el("span", "pill " + (r.status === "ok" ? "ok" : "warn"), r.status === "ok" ? (r.attempts > 1 ? "Validée au 2e essai" : "Validée") : r.status === "skipped" ? "Pas assez de faits, non écrite" : "Refusée par les contrôles"));
  head.append(el("span", "pill info", r.sourceText ? "Texte source disponible" : "Sans texte source"));
  if (r.goat) head.append(el("span", "pill info", "Données GOAT"));
  c.append(head);
  if (r.status !== "ok" && r.problems.length) { const ul = el("ul", "problems"); r.problems.forEach((p) => ul.append(el("li", "", p))); c.append(ul); }
  const cols = el("div", "cols");
  const a = el("div", "col"); a.append(el("h3", "", "Aujourd'hui sur le site"));
  const s1 = el("div", "serp"); s1.append(el("b", "", r.before.seoTitle || "(pas de titre Google)"), el("p", "", r.before.seoDescription || "(pas de description Google)")); a.append(s1);
  a.append(el("div", "old", r.before.description || "(aucune description)"));
  a.append(field("Traductions existantes", (r.before.hasDe ? "allemand oui" : "allemand non") + ", " + (r.before.hasEn ? "anglais oui" : "anglais non")));
  const b = el("div", "col"); b.append(el("h3", "", "Nouvelle fiche")); b.dataset.after = "1";
  cols.append(a, b); c.append(cols); c._row = r; c._after = b;
  return c;
}
function fill(c) {
  const r = c._row, b = c._after, p = r.pages && r.pages[lang];
  b.replaceChildren(el("h3", "", "Nouvelle fiche"));
  if (!p) { b.append(el("p", "old", "Aucun texte généré.")); return; }
  const s = el("div", "serp"); s.append(el("b", "", p.seoTitle), el("p", "", p.metaDescription)); b.append(s);
  const d = el("div", "desc"); d.innerHTML = p.descriptionHtml; b.append(d);
  b.append(field("Texte de la première image", p.firstImageAlt));
  const dl = el("dl", "faq"); p.faq.forEach((q) => dl.append(el("dt", "", q.question), el("dd", "", q.answer))); b.append(dl);
}
const cards = rows.map(card); cards.forEach((c) => { fill(c); list.append(c); });
function apply() {
  cards.forEach((c) => { c.hidden = !(filter === "all" || (filter === "review" ? c.dataset.status !== "ok" : c.dataset.kind === filter)); });
}
function wire(id, key, set) {
  document.getElementById(id).addEventListener("click", (e) => {
    const btn = e.target.closest("button"); if (!btn) return;
    document.querySelectorAll("#" + id + " button").forEach((x) => x.setAttribute("aria-pressed", String(x === btn)));
    set(btn.dataset[key]);
  });
}
wire("langs", "lang", (v) => { lang = v; cards.forEach(fill); });
wire("filters", "filter", (v) => { filter = v; apply(); });
</script>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, "index.html"), html);
console.log(JSON.stringify(summary, null, 1));
