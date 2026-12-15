/**
 * Synchronises the SAV reply templates of Gorgias from docs/sav/modeles.json, the only place they are written.
 * Each template becomes two macros, « SAV <clé>. <titre> [FR] » and « [DE] »: created when missing, rewritten when
 * the text differs. The macros named in « supprimer » are deleted. A macro « SAV … » that the file no longer lists
 * is only reported. Safe to run again.
 *
 *   GORGIAS_DOMAIN=… GORGIAS_USER_EMAIL=… GORGIAS_API_KEY=… node scripts/sav/sync-gorgias-macros.mjs [--apply]
 *
 * Without --apply it only says what it would do. No key is printed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const need = (k) => {
  const v = String(process.env[k] ?? "").trim().replace(/^["']|["']$/g, "");
  if (!v) throw new Error(`Variable manquante : ${k}`);
  return v;
};
const apply = process.argv.includes("--apply");
const here = path.dirname(fileURLToPath(import.meta.url));
const source = JSON.parse(fs.readFileSync(path.join(here, "../../docs/sav/modeles.json"), "utf8"));

export const escapeHtml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const macroName = (m, lang) => `SAV ${m.key}. ${m.title} [${lang.toUpperCase()}]`;
export function macroBody(m, lang, signature) {
  const text = m.signature === false ? m.text[lang] : `${m.text[lang]}${signature[lang]}`;
  const html = `<div>${text.split("\n").map(escapeHtml).join("<br>")}</div>`;
  return { body_text: text, body_html: html };
}
/** The wanted macros, in file order. */
export function wanted(src) {
  return src.modeles.flatMap((m) =>
    ["fr", "de"].map((lang) => ({ key: m.key, lang, name: macroName(m, lang), body: macroBody(m, lang, src.signature) })),
  );
}
/** The existing macro that stands for one template and language, whatever its title says today. */
export const sameSlot = (name, w) => name.startsWith(`SAV ${w.key}. `) && name.endsWith(`[${w.lang.toUpperCase()}]`);

async function main() {
  const domain = need("GORGIAS_DOMAIN").replace(/^https?:\/\//, "").replace(/\.gorgias\.com.*$/, "");
  const auth = `Basic ${Buffer.from(`${need("GORGIAS_USER_EMAIL")}:${need("GORGIAS_API_KEY")}`).toString("base64")}`;
  const api = async (method, p, body, attempt = 0) => {
    const res = await fetch(`https://${domain}.gorgias.com${p}`, {
      method,
      headers: { authorization: auth, accept: "application/json", "user-agent": "resell-sav-sync", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 && attempt < 6) {
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      return api(method, p, body, attempt + 1);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Gorgias ${method} ${p} : ${res.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : null;
  };
  const existing = [];
  for (let cursor = null; ; ) {
    const page = await api("GET", `/api/macros?limit=100${cursor ? `&cursor=${cursor}` : ""}`);
    existing.push(...(page.data ?? []));
    cursor = page.meta?.next_cursor;
    if (!cursor) break;
  }
  const say = (s) => console.log(`${apply ? "" : "[à blanc] "}${s}`);
  const used = new Set();
  for (const w of wanted(source)) {
    const actions = [{ name: "setResponseText", title: "Add response text", type: "user", arguments: w.body }];
    const cur = existing.find((m) => !used.has(m.id) && sameSlot(m.name, w));
    if (!cur) {
      say(`créer   ${w.name}`);
      if (apply) await api("POST", "/api/macros", { name: w.name, language: w.lang, actions });
      continue;
    }
    used.add(cur.id);
    const curText = cur.actions?.find((a) => a.name === "setResponseText")?.arguments?.body_text ?? "";
    if (cur.name === w.name && curText === w.body.body_text && cur.language === w.lang) continue;
    say(`changer ${w.name}`);
    if (apply) await api("PUT", `/api/macros/${cur.id}`, { name: w.name, language: w.lang, actions });
  }
  const remove = new Set((source.supprimer ?? []).map((n) => n.trim()));
  for (const m of existing) {
    if (remove.has(m.name.trim())) {
      say(`retirer ${m.name}`);
      if (apply) await api("DELETE", `/api/macros/${m.id}`);
    } else if (m.name.startsWith("SAV ") && !used.has(m.id)) console.log(`hors liste (laissé) : ${m.name}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
