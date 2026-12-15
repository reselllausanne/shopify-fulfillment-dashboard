/**
 * Actions the « À traiter » page can trigger (docs/OPS-CONSOLE-SPEC.md §0.10 E).
 * No new buying logic: each one calls the buyer's existing control surface or writes the
 * data-volume file the buyer already reads, then records a `manual` verdict so the line's
 * state and history show who did what.
 */
import fs from "node:fs/promises";
import { hold, release } from "@/lib/stockxBuyer/control";
import { LINE_CAPS_FILE, parseLineCaps } from "@/lib/stockxBuyer/lineCap";
import { LINE_OVERRIDES_FILE } from "@/lib/stockxBuyer/lineOverride";
import { readJson, writeJsonAtomic } from "@/lib/stockxBuyer/ledger";
import { recordVerdict, type VerdictChannel } from "@/lib/stockxBuyer/verdictStore";

export type OpsActionInput =
  | { action: "release"; lineKey: string; channel: VerdictChannel; orderRef: string; by: string }
  | { action: "hold"; lineKey: string; channel: VerdictChannel; orderRef: string; by: string; reason: string }
  | {
      action: "accept_cap";
      lineKey: string;
      channel: VerdictChannel;
      orderRef: string;
      by: string;
      capChf: number;
      /** Galaxus line id (line-overrides.json). Shopify lines use line-caps keyed by order ref. */
      galaxusLineId?: string | null;
      maxUnits?: number | null;
      /** Loss in % the human accepts; > 10 needs the admin role (checked by the route). */
      lossPct?: number | null;
    };

export type OpsActionResult = { ok: true; message: string } | { ok: false; error: string };

const MAX_LINE_KEY = 200;

function validKey(k: string): boolean {
  return /^(shopify|galaxus):[A-Za-z0-9#_:-]{1,190}$/.test(k) && k.length <= MAX_LINE_KEY;
}

export async function runOpsAction(input: OpsActionInput): Promise<OpsActionResult> {
  if (!validKey(input.lineKey)) return { ok: false, error: "lineKey invalide" };
  const by = String(input.by || "console").slice(0, 60);
  switch (input.action) {
    case "release": {
      const msg = await release(input.lineKey);
      await recordVerdict({
        channel: input.channel,
        orderRef: input.orderRef,
        lineKey: input.lineKey,
        status: "released",
        reason: "manual_release",
        detail: `par ${by}`,
        source: "manual",
      });
      return { ok: true, message: msg };
    }
    case "hold": {
      const reason = String(input.reason || "").trim().slice(0, 120);
      if (!reason) return { ok: false, error: "Motif obligatoire" };
      await hold(input.lineKey, `${reason} (${by})`);
      await recordVerdict({
        channel: input.channel,
        orderRef: input.orderRef,
        lineKey: input.lineKey,
        status: "held",
        reason: "manual_hold",
        detail: `manual_hold:${reason} (${by})`,
        source: "manual",
      });
      return { ok: true, message: `En attente : ${reason}` };
    }
    case "accept_cap": {
      const cap = Math.round(Number(input.capChf));
      if (!Number.isFinite(cap) || cap <= 0 || cap > 5000) return { ok: false, error: "Plafond invalide (1–5000 CHF)" };
      if (input.channel === "shopify") {
        // Shopify lines: the per-order cap file the supervisor already reads.
        const raw = await readJson<Record<string, unknown>>(LINE_CAPS_FILE, {});
        const caps = parseLineCaps(raw);
        const key = input.orderRef.replace(/^#/, "");
        caps.set(key, cap);
        caps.set(`#${key}`, cap);
        await writeJsonAtomic(LINE_CAPS_FILE, Object.fromEntries(caps));
      } else {
        const lineId = String(input.galaxusLineId ?? "").trim();
        if (!lineId) return { ok: false, error: "Ligne Galaxus inconnue" };
        const raw = await readJson<unknown[]>(LINE_OVERRIDES_FILE, []);
        const list = Array.isArray(raw) ? raw.filter((r) => !(r && typeof r === "object" && (r as { lineId?: string }).lineId === lineId)) : [];
        const maxUnits = input.maxUnits != null && Number.isFinite(Number(input.maxUnits)) && Number(input.maxUnits) > 0 ? Math.floor(Number(input.maxUnits)) : undefined;
        list.push({ lineId, capChf: cap, ...(maxUnits ? { maxUnits } : {}), by, at: new Date().toISOString() });
        await writeJsonAtomic(LINE_OVERRIDES_FILE, list);
      }
      // A cap retries a margin refusal right away (lineCapBypassesBlock / overrideBypassesBlock).
      await release(input.lineKey).catch(() => undefined);
      await recordVerdict({
        channel: input.channel,
        orderRef: input.orderRef,
        lineKey: input.lineKey,
        status: "released",
        reason: "manual_cap",
        detail: `plafond ${cap} CHF${input.lossPct != null ? `, perte acceptée ${input.lossPct} %` : ""} (${by})`,
        pageTotalChf: cap,
        source: "manual",
      });
      return { ok: true, message: `Plafond ${cap} CHF enregistré, achat relancé` };
    }
    default:
      return { ok: false, error: "Action inconnue" };
  }
}

/** For tests / diagnostics: the two files this module writes. */
export const OPS_ACTION_FILES = { lineCaps: LINE_CAPS_FILE, lineOverrides: LINE_OVERRIDES_FILE };

export async function fileExists(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then(() => true)
    .catch(() => false);
}
