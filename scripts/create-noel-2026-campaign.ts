/**
 * Christmas 2026 cut-off mails, Klaviyo Email List (subscribed only) minus exclusion segment.
 *   A = 13 Dec: last day for Christmas, code NOEL10 −10 % (not on struck-through prices), until 23:59.
 *   B = 20 Dec: only in-stock (48 h) or Express orders still arrive before Christmas.
 * Flags: --discount (create collection + code, idempotent), --mail=A|B, --preview (TEST list only), --schedule=<ISO>.
 */
import { readFileSync } from "node:fs";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

const PACK = "/Users/resell-lausanne/Downloads/Resell_Lausanne_BFCM_2026 3/emails/08_cloture.html";
const LIST_ALL = "QNJ57e";
const SEG_EXCLUDE = "Xv2cGF";
const TEST_LIST = "W2mNct";
const SITE = "https://www.resell-lausanne.ch";
const CODE = "NOEL10";
const CODE_STARTS = "2026-12-12T23:00:00Z";
const CODE_ENDS = "2026-12-13T22:59:59Z";
const COLLECTION_HANDLE = "noel-10-hors-soldes";
// Shopify smart collections cannot match "no compare-at price", so struck-through products get this tag instead.
const EXCLUDE_TAG = "noel10-exclu";
const MAIL = process.argv.find((a) => a.startsWith("--mail="))?.split("=")[1] ?? "";
const PREVIEW = process.argv.includes("--preview");
const SCHEDULE = process.argv.find((a) => a.startsWith("--schedule="))?.split("=")[1];
const H = {
  Authorization: `Klaviyo-API-Key ${process.env.KLAVIYO_PRIVATE_API_KEY}`,
  accept: "application/vnd.api+json",
  "content-type": "application/vnd.api+json",
  revision: "2025-10-15",
};
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const utm = (url: string, html = true) => {
  const j = html ? "&amp;" : "&";
  return `${url}${url.includes("?") ? j : "?"}utm_source=email${j}utm_medium=noel${j}utm_campaign=noel_2026_${MAIL.toLowerCase()}`;
};

async function k(path: string, method: string, body?: unknown): Promise<any> {
  let r: Response | undefined;
  for (let i = 0; i < 6 && !r; i++) {
    try {
      r = await fetch(`https://a.klaviyo.com/api/${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
    } catch {
      await new Promise((x) => setTimeout(x, 4000));
    }
  }
  if (!r) throw new Error("network");
  const t = await r.text();
  if (!r.ok) throw new Error(`${path} ${r.status} ${t.slice(0, 400)}`);
  return t ? JSON.parse(t) : {};
}

async function sg(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const r: any = await shopifyGraphQL(query, variables);
  if (r.errors?.length) throw new Error(JSON.stringify(r.errors).slice(0, 400));
  return r.data;
}

async function tagStruckThrough() {
  const ids = new Set<string>();
  for (const handle of ["black-friday", "soldes"]) {
    let after: string | null = null;
    do {
      const d: any = await sg(`query($h:String!,$a:String){ collectionByHandle(handle:$h){ products(first:100, after:$a){ nodes{ id } pageInfo{ hasNextPage endCursor } } } }`, { h: handle, a: after });
      const page = d.collectionByHandle.products;
      page.nodes.forEach((n: any) => ids.add(n.id));
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
  }
  for (const id of ids) {
    const r = await sg(`mutation($id:ID!,$t:[String!]!){ tagsAdd(id:$id, tags:$t){ userErrors{ message } } }`, { id, t: [EXCLUDE_TAG] });
    if (r.tagsAdd.userErrors.length) throw new Error(JSON.stringify(r.tagsAdd.userErrors));
  }
  console.log("tagged struck-through products", ids.size);
}

async function ensureDiscount() {
  await tagStruckThrough();
  const found = await sg(`query($q:String){ collections(first:1, query:$q){ nodes{ id productsCount{count} } } }`, { q: `handle:${COLLECTION_HANDLE}` });
  let collectionId = found.collections.nodes[0]?.id;
  if (!collectionId) {
    const c = await sg(
      `mutation($input: CollectionInput!){ collectionCreate(input:$input){ collection{ id } userErrors{ field message } } }`,
      { input: { title: "Noël −10 % (hors prix barrés)", handle: COLLECTION_HANDLE, ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "NOT_EQUALS", condition: EXCLUDE_TAG }] } } },
    );
    if (c.collectionCreate.userErrors.length) throw new Error(JSON.stringify(c.collectionCreate.userErrors));
    collectionId = c.collectionCreate.collection.id;
    console.log("collection created", collectionId);
  } else console.log("collection exists", collectionId, found.collections.nodes[0].productsCount.count);

  const d = await sg(`query($q:String!){ codeDiscountNodeByCode(code:$q){ id } }`, { q: CODE });
  if (d.codeDiscountNodeByCode) return console.log("code exists", d.codeDiscountNodeByCode.id);
  const r = await sg(
    `mutation($d: DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount:$d){ codeDiscountNode{ id } userErrors{ field message } } }`,
    {
      d: {
        title: `${CODE} Noël 2026 dernier jour`,
        code: CODE,
        startsAt: CODE_STARTS,
        endsAt: CODE_ENDS,
        customerSelection: { all: true },
        customerGets: { value: { percentage: 0.1 }, items: { collections: { add: [collectionId] } } },
        appliesOncePerCustomer: true,
        combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true },
      },
    },
  );
  if (r.discountCodeBasicCreate.userErrors.length) throw new Error(JSON.stringify(r.discountCodeBasicCreate.userErrors));
  console.log("code created", r.discountCodeBasicCreate.codeDiscountNode.id);
}

const STOCK = "EN STOCK · LIVRÉ EN 48 H";
const EXPRESS = "EXPRESS · AVANT NOËL";
type Slot = { handle: string; label: string };
type Pick = { title: string; url: string; image: string; price: number; label: string };
async function picksFor(slots: readonly Slot[]): Promise<Pick[]> {
  const out: Pick[] = [];
  for (const s of slots) {
    const d = await sg(`query($h:String!){ productByHandle(handle:$h){ title handle status featuredImage{ url } variants(first:40){ nodes{ price compareAtPrice availableForSale } } } }`, { h: s.handle });
    const p = d.productByHandle;
    if (!p || p.status !== "ACTIVE" || !p.featuredImage?.url) throw new Error(`pick not active: ${s.handle}`);
    const vs = p.variants.nodes.filter((v: any) => v.availableForSale && !v.compareAtPrice);
    if (vs.length < 2) throw new Error(`pick not available: ${s.handle}`);
    out.push({ title: p.title, url: `${SITE}/products/${p.handle}`, image: p.featuredImage.url, price: Math.min(...vs.map((v: any) => Number(v.price))), label: s.label });
  }
  return out;
}

const card = (p: Pick) =>
  `<tr><td class="dm-border" style="border-top:1px solid #DDDDD7;padding:18px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td width="40%" valign="middle" style="padding-right:16px;"><a href="${utm(p.url)}"><img src="${esc(p.image)}" width="190" alt="${esc(p.title)}" style="display:block;width:100%;max-width:190px;height:auto;border:0;" /></a></td><td width="60%" valign="middle"><p class="dm-muted" style="margin:0 0 6px;font:700 10px Arial,Helvetica,sans-serif;letter-spacing:1px;color:#666660;">${p.label}</p><p class="dm-ink product-name" style="margin:0 0 10px;font:700 17px/22px Arial,Helvetica,sans-serif;color:#101010;">${esc(p.title)}</p><p class="dm-ink" style="margin:0 0 10px;font:700 18px Arial,Helvetica,sans-serif;color:#101010;">dès CHF ${p.price.toFixed(2)}</p><a class="dm-ink" href="${utm(p.url)}" style="font:700 12px Arial,Helvetica,sans-serif;color:#101010;text-decoration:underline;">Voir la paire&nbsp;→</a></td></tr></table></td></tr>`;

const button = (label: string, url: string, dark: boolean) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px;"><tr><td ${dark ? 'bgcolor="#101010"' : 'class="dm-border"'} style="${dark ? "background:#101010;" : "border:2px solid #101010;"}padding:15px 26px;"><a href="${utm(url)}" style="font:700 13px Arial,Helvetica,sans-serif;letter-spacing:1px;color:${dark ? "#FFFFFF" : "#101010"};text-decoration:none;" ${dark ? "" : 'class="dm-ink"'}>${label}&nbsp;→</a></td></tr></table>`;

const p = (s: string) => `<p class="dm-copy" style="margin:0 0 16px;font:400 16px/24px Arial,Helvetica,sans-serif;color:#101010;">${s}</p>`;

const MAILS = {
  A: {
    name: "Noël 2026 — A Dernier jour (−10 %)",
    subject: "Dernier jour pour Noël : −10 % jusqu’à minuit",
    preview: "Commande aujourd’hui en stock ou en Express, livré avant le 24.",
    listTitle: "NOS COUPS DE CŒUR",
    slots: [
      { handle: "air-jordan-1-retro-high-og-gorge-green", label: STOCK },
      { handle: "asics-gel-1130-white-clay-canyon", label: STOCK },
      { handle: "nike-sb-dunk-low-what-the-p-rod", label: STOCK },
      { handle: "ugg-lowmel-chestnut", label: EXPRESS },
    ],
    kicker: "DIMANCHE 13 DÉCEMBRE · JUSQU’À 23 H 59",
    headline: "DERNIER<br />JOUR POUR<br />NOËL.",
    body:
      p("C’est aujourd’hui le dernier jour pour commander et recevoir tes paires avant Noël.") +
      p("Pour être sûr que ça arrive à temps, choisis une paire <strong>en stock</strong> (livrée en 48 h) ou une taille avec l’option <strong>Express</strong>."),
    box: `<strong style="font-size:17px;">−10 % avec le code ${CODE}</strong><br />Valable aujourd’hui jusqu’à 23 h 59, une fois par client. Hors paires déjà à prix barré.`,
    text:
      "DERNIER JOUR POUR NOËL\nDimanche 13 décembre, jusqu’à 23 h 59.\n\nC’est aujourd’hui le dernier jour pour commander et recevoir tes paires avant Noël.\nPour être sûr que ça arrive à temps, choisis une paire en stock (livrée en 48 h) ou une taille avec l’option Express.\n\n" +
      `−10 % AVEC LE CODE ${CODE}\nValable aujourd’hui jusqu’à 23 h 59, une fois par client. Hors paires déjà à prix barré.\n\n`,
  },
  B: {
    name: "Noël 2026 — B Stock et Express seulement",
    subject: "Encore à temps pour Noël : stock et Express",
    preview: "Seules les paires en stock et les tailles Express arrivent avant le 24.",
    listTitle: "EN STOCK À BUSSIGNY",
    slots: [
      { handle: "fear-of-god-essentials-fleece-hoodie-light-heather-gray", label: STOCK },
      { handle: "fear-of-god-essentials-fleece-hoodie-fw24-black", label: STOCK },
      { handle: "fear-of-god-essentials-fleece-essential-sweatpant-light-heather-gray", label: STOCK },
      { handle: "supreme-hanes-boxer-briefs-black", label: STOCK },
    ],
    kicker: "LIVRAISON AVANT NOËL",
    headline: "ENCORE<br />À TEMPS.",
    body:
      p("Il reste quelques jours, mais plus pour tout le catalogue.") +
      p("Seules les commandes <strong>en stock</strong> (livrées en 48 h) et les tailles avec l’option <strong>Express</strong> arriveront avant Noël. Les autres commandes seront livrées après les fêtes."),
    box: `<strong style="font-size:17px;">Pour offrir sans stress</strong><br />Choisis une paire marquée « Livraison 48 h » ou une taille Express, et commande au plus vite.`,
    text:
      "ENCORE À TEMPS POUR NOËL\n\nIl reste quelques jours, mais plus pour tout le catalogue.\nSeules les commandes en stock (livrées en 48 h) et les tailles avec l’option Express arriveront avant Noël. Les autres commandes seront livrées après les fêtes.\n\n",
  },
} as const;

(async () => {
  if (process.argv.includes("--discount")) await ensureDiscount();
  if (!MAIL) return;
  const M = MAILS[MAIL as "A" | "B"];
  if (!M) throw new Error("--mail=A|B");

  const picks = await picksFor(M.slots);
  console.log("picks", picks.map((x) => `${x.title} ${x.price}`).join(" | "));

  const src = readFileSync(PACK, "utf8");
  const heroAt = src.indexOf('<tr><td class="pad" bgcolor="#101010"');
  const footAt = src.indexOf('<tr><td class="pad dm-panel" style="padding:15px 38px 30px;');
  if (heroAt < 0 || footAt < heroAt) throw new Error("08 layout anchors missing");
  const head = src
    .slice(0, heroAt)
    .replace(/<title>[^<]*<\/title>/, `<title>${M.subject}</title>`)
    .replace(/(mso-hide:all;">)[^&]*/, `$1${M.preview}`);
  const foot = src.slice(footAt).replace("Stock local. Dans la limite des disponibilités.", "Dans la limite des stocks disponibles. Délais de livraison indicatifs.");
  if (!foot.includes("{% unsubscribe_link %}")) throw new Error("unsubscribe missing");

  const hero = `<tr><td class="pad" bgcolor="#101010" style="padding:30px 38px;background:#101010;"><p style="margin:0 0 20px;font:700 10px/16px Arial,Helvetica,sans-serif;letter-spacing:1.8px;color:#55b3f3;">${M.kicker}</p><h1 class="headline" style="margin:0;font:900 58px/57px Arial,Helvetica,sans-serif;letter-spacing:-2.5px;color:#FFFFFF;">${M.headline}</h1></td></tr>`;
  const intro = `<tr><td class="pad dm-panel" style="padding:30px 38px 8px;background:#FFFFFF;">${M.body}</td></tr>`;
  const box = `<tr><td class="pad dm-panel" style="padding:6px 38px 22px;background:#FFFFFF;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="dm-border dm-ink" style="border:2px solid #101010;padding:16px 18px;font:400 15px/22px Arial,Helvetica,sans-serif;color:#101010;">${M.box}</td></tr></table></td></tr>`;
  const ctas = `<tr><td class="pad dm-panel" style="padding:4px 38px 18px;background:#FFFFFF;">${button("VOIR LES PAIRES EN STOCK", `${SITE}/collections/livraison-48h`, true)}${button("VOIR LES TAILLES EXPRESS", `${SITE}/collections/express-delivery`, false)}</td></tr>`;
  const list = `<tr><td class="pad dm-panel" style="padding:8px 38px 20px;background:#FFFFFF;"><p class="dm-ink" style="margin:0 0 8px;font:700 11px Arial,Helvetica,sans-serif;letter-spacing:1.6px;color:#101010;">${M.listTitle}</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${picks.map(card).join("")}</table></td></tr>`;
  const html = head + hero + intro + box + ctas + list + foot;

  const text =
    M.text +
    `Voir les paires en stock → ${utm(`${SITE}/collections/livraison-48h`, false)}\nVoir les tailles Express → ${utm(`${SITE}/collections/express-delivery`, false)}\n\n` +
    `${M.listTitle}\n` +
    picks.map((x) => `${x.title} — dès CHF ${x.price.toFixed(2)}\n${utm(x.url, false)}\n`).join("\n") +
    "\nResell Lausanne · Chemin de Bas-de-Plan 6 · 1030 Bussigny\nSe désinscrire : {% unsubscribe_link %}\n";

  const name = `${PREVIEW ? "[TEST] " : ""}${M.name}`;
  const tpl = await k("templates/", "POST", { data: { type: "template", attributes: { name, editor_type: "CODE", html, text } } });
  const camp = await k("campaigns/", "POST", {
    data: {
      type: "campaign",
      attributes: {
        name,
        audiences: PREVIEW ? { included: [TEST_LIST], excluded: [] } : { included: [LIST_ALL], excluded: [SEG_EXCLUDE] },
        send_options: { use_smart_sending: !PREVIEW },
        send_strategy: { method: "immediate" },
        "campaign-messages": {
          data: [
            {
              type: "campaign-message",
              attributes: {
                definition: {
                  channel: "email",
                  label: name,
                  content: { subject: M.subject, preview_text: M.preview, from_email: "Contact@resell-lausanne.ch", from_label: "Resell Lausanne", reply_to_email: "Contact@resell-lausanne.ch" },
                },
              },
            },
          ],
        },
      },
    },
  });
  const id = camp.data.id;
  const mid = camp.data.relationships["campaign-messages"].data[0].id;
  await k("campaign-message-assign-template", "POST", {
    data: { type: "campaign-message", id: mid, relationships: { template: { data: { type: "template", id: tpl.data.id } } } },
  });
  if (PREVIEW) {
    const j = await k("campaign-send-jobs/", "POST", { data: { type: "campaign-send-job", id } });
    console.log(`${MAIL} preview -> TEST list only`, id, j.data.attributes.status);
  } else {
    console.log("DRAFT", id);
    if (SCHEDULE) {
      await k(`campaigns/${id}`, "PATCH", { data: { type: "campaign", id, attributes: { send_strategy: { method: "static", datetime: SCHEDULE, options: { is_local: false } } } } });
      const j = await k("campaign-send-jobs/", "POST", { data: { type: "campaign-send-job", attributes: { id } } });
      console.log("SCHEDULED", SCHEDULE, j.data.attributes.status);
    }
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
