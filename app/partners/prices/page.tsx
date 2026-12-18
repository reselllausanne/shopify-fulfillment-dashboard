"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../_components/Button";
import { Card, CardHeader } from "../_components/Card";
import { DisabledSwitch } from "../_components/DisabledAction";
import { EmptyState } from "../_components/EmptyState";
import { SearchIcon, StoreIcon, TagIcon } from "../_components/icons";
import { KpiTile } from "../_components/KpiTile";
import { Money, MoneyRange } from "../_components/Money";
import { Notice } from "../_components/Notice";
import { PageHeader } from "../_components/PageHeader";
import { ProductThumb } from "../_components/ProductThumb";
import { RequestForm } from "../_components/RequestForm";
import { SkeletonRows } from "../_components/Skeleton";
import { Chip } from "../_components/StatusChip";
import { StockModuleGate } from "../_components/StockModuleGate";
import { HAIRLINE, INPUT, TABLE_HEAD, TEXT, TEXT_FAINT, TEXT_MUTED, cx } from "../_components/ui";
import { errorMessage, partnerApi, type MarketRef, type PartnerItemGroup, type PricingRuleRow } from "../_lib/api";
import { formatCount, pairs, productTitle } from "../_lib/format";
import { NO_PRICE_LABEL } from "../_lib/labels";
import { usePartnerPortal } from "../_lib/portal";
import { useDebounced } from "../_lib/useApi";

const PAGE_SIZE = 30;

type ChannelView = { id: string; name: string; active: boolean; note: string };

/** Who holds the lowest offer: StockX, the partner's own dropshipping feed, or another seller in our tables. */
const sourceLabel = (key: string | null, partnerKey: string | null) => {
  if (!key) return "fournisseurs";
  if (/^stx/i.test(key)) return "StockX";
  const prefix = key.split("_")[0]?.toUpperCase() ?? "";
  if (partnerKey && prefix === partnerKey.toUpperCase()) return "votre flux dropshipping";
  return "autre vendeur";
};

type LineMode = "FIXED" | "NET" | "UNDERCUT_CHF" | "UNDERCUT_PCT";
type UiMode = "NET" | "AUTO";
const UI_MODES: { id: UiMode; label: string; hint: string }[] = [
  { id: "NET", label: "Je reçois", hint: "Montant que je veux recevoir" },
  { id: "AUTO", label: "Auto", hint: "Auto : sous le plus bas" },
];

const toNum = (v: string) => Number(v.replace(",", "."));

/** Commission when the agreement states none (same default as the settlement). */
const DEFAULT_COMMISSION = 0.1;

/**
 * What an « Auto » rule gives today, as the server computes it (lib/warehouse/pricing.ts priceForMode): the lowest
 * price minus the gap, to 5 centimes, never more than 30 % under it; then what the depositor receives once our
 * commission (and fixed fee) is taken.
 */
function autoEstimate(
  lowest: number,
  gap: number,
  unit: "CHF" | "PCT",
  terms: { commissionRate: number | null; fixedFee: number | null } | null
): { sale: number; net: number; rate: number } {
  const raw = unit === "CHF" ? lowest - gap : lowest * (1 - gap / 100);
  const floor = Math.round(lowest * 0.7 * 20) / 20;
  const sale = Math.max(floor, Math.round(raw * 20) / 20);
  const rate = terms?.commissionRate ?? DEFAULT_COMMISSION;
  const net = Math.max(0, Math.round((sale * (1 - rate) - (terms?.fixedFee ?? 0)) * 100) / 100);
  return { sale, net, rate };
}

const FIELD = "h-11 sm:h-9 !py-0 text-base sm:text-sm";

/** Number field with its unit written inside, on the right. */
function AmountInput({ unit, className, ...rest }: { unit: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={cx("relative", className)}>
      <input inputMode="decimal" {...rest} className={cx(INPUT, FIELD, "pr-11 text-right tabular-nums")} />
      <span className={cx("pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs", TEXT_FAINT)}>{unit}</span>
    </div>
  );
}

/** Small segmented control (radio group): big tap targets on a phone, compact on desktop. */
function Segmented<T extends string>({ value, options, onChange, label, disabled, className }: { value: T; options: { id: T; label: string }[]; onChange: (id: T) => void; label: string; disabled?: boolean; className?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={cx("flex overflow-hidden rounded-lg border border-[#D9DDD9] text-[13px] dark:border-slate-700", className)}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          disabled={disabled}
          onClick={() => onChange(o.id)}
          className={cx(
            "min-h-[44px] flex-1 whitespace-nowrap px-3 font-medium disabled:opacity-60 sm:min-h-[36px]",
            value === o.id ? "bg-[#02C73A] text-[#04220D]" : "bg-white text-[#141A16] hover:bg-[#F7F8F7] dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The whole pricing of a model on ONE compact control: "Je reçois" (the payout the partner wants; the sale price
 * follows from the agreement) or "Auto" (stay X CHF / X % under the lowest market price, never more than 30 % under
 * that price). The sale price is never typed by the partner. It saves by itself (Entrée, or leaving the control) or with the button.
 */
function PriceLine({
  itemIds,
  rule,
  currentNet,
  disabled,
  onSave,
  bulk,
  lowest,
}: {
  itemIds: string[];
  /** Lowest market price of this model (other sellers only), for the « Auto » estimate; absent in bulk. */
  lowest?: number | null;
  rule: PricingRuleRow | undefined;
  currentNet: string | null;
  disabled: boolean;
  onSave: (itemIds: string[], mode: LineMode, value: string, floor: string) => void;
  bulk?: boolean;
}) {
  const ruleMode = rule?.mode as LineMode | undefined;
  // A sale price set before (FIXED) is shown as what the partner receives for it: the one figure they manage.
  const initialUi: UiMode = ruleMode === "UNDERCUT_CHF" || ruleMode === "UNDERCUT_PCT" ? "AUTO" : "NET";
  const initial = {
    ui: initialUi,
    unit: (ruleMode === "UNDERCUT_PCT" ? "PCT" : "CHF") as "CHF" | "PCT",
    value:
      rule && (initialUi === "AUTO" || ruleMode === initialUi)
        ? Number(rule.amount).toString()
        : currentNet
          ? Number(currentNet).toFixed(2)
          : "",
  };
  const [ui, setUi] = useState<UiMode>(initial.ui);
  const [unit, setUnit] = useState<"CHF" | "PCT">(initial.unit);
  const [value, setValue] = useState(initial.value);
  const key = `${initial.ui}|${initial.unit}|${initial.value}`;
  useEffect(() => {
    setUi(initial.ui);
    setUnit(initial.unit);
    setValue(initial.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const auto = ui === "AUTO";
  const { summary } = usePartnerPortal();
  const terms = summary?.terms ?? null;
  const ratePct = Math.round((terms?.commissionRate ?? DEFAULT_COMMISSION) * 100);
  const estimate = auto && lowest != null && lowest > 0 && toNum(value) > 0 ? autoEstimate(lowest, toNum(value), unit, terms) : null;
  const apiMode: LineMode = ui === "NET" ? "NET" : unit === "PCT" ? "UNDERCUT_PCT" : "UNDERCUT_CHF";
  const valid = toNum(value) > 0;
  const changed = ui !== initial.ui || unit !== initial.unit || value !== initial.value;
  const save = () => {
    if (!valid || !changed || disabled) return;
    onSave(itemIds, apiMode, value.trim().replace(",", "."), "");
  };
  const pick = (next: UiMode) => {
    if (next === ui) return;
    setUi(next);
    if (next === "AUTO") {
      if (ui !== "AUTO") setValue(unit === "CHF" ? "1" : "2");
    } else {
      setValue(currentNet ? Number(currentNet).toFixed(2) : "");
    }
  };
  return (
    <div
      className="flex flex-col gap-2"
      onBlur={(e) => {
        // Save when the focus leaves the whole control (not when moving between its fields).
        if (!bulk && !e.currentTarget.contains(e.relatedTarget as Node | null)) save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={ui} options={UI_MODES} onChange={pick} label="Méthode de prix" disabled={disabled} className="w-full sm:w-[236px]" />
        <AmountInput
          unit={auto ? (unit === "PCT" ? "%" : "CHF") : "CHF"}
          value={value}
          disabled={disabled}
          placeholder={auto ? "− 1" : ui === "NET" ? "Net" : "Prix"}
          aria-label={auto ? "Écart sous le prix le plus bas" : UI_MODES.find((m) => m.id === ui)!.hint}
          onChange={(e) => setValue(e.target.value)}
          className="min-w-0 flex-1 sm:w-28 sm:flex-none"
        />
        {auto ? (
          <>
            <Segmented value={unit} options={[{ id: "CHF", label: "CHF" }, { id: "PCT", label: "%" }]} onChange={(u) => { setUnit(u); if (value === "1" || value === "2") setValue(u === "CHF" ? "1" : "2"); }} label="Unité de l'écart" disabled={disabled} className="w-24 shrink-0" />
          </>
        ) : null}
        {bulk ? (
          <Button variant="primary" disabled={!valid || disabled} onClick={save} className="min-h-[44px] w-full sm:min-h-[36px] sm:w-auto">
            Appliquer
          </Button>
        ) : (
          <Button variant="primary" disabled={!valid || !changed || disabled} onClick={save} className="min-h-[44px] w-full sm:min-h-[36px] sm:w-auto">
            Enregistrer
          </Button>
        )}
      </div>
      {auto ? (
        <div className="space-y-0.5">
          <p className={cx("text-xs", TEXT_FAINT)}>Toujours {unit === "PCT" ? `${value || "X"} %` : `${value || "X"} CHF`} sous le prix le plus bas. Plancher automatique : jamais plus de 30 % sous ce prix.</p>
          {estimate ? (
            <p className="text-xs">
              <span className={TEXT_FAINT}>Prix de vente {estimate.sale.toFixed(2)} CHF · </span>
              <span className="font-semibold text-[#017723] dark:text-[#5BE584]">vous recevez {estimate.net.toFixed(2)} CHF</span>
              <span className={TEXT_FAINT}> ({ratePct} % de commission déduits)</span>
            </p>
          ) : (
            <p className={cx("text-xs", TEXT_FAINT)}>
              Vous recevez le prix de vente moins {ratePct} % de commission.{!bulk && lowest == null ? " Aucun prix d'un autre vendeur pour ce modèle : choisissez « Je reçois »." : ""}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function PriceTable({
  groups,
  market,
  rules,
  partnerKey,
  selected,
  onToggle,
  onToggleAll,
  onSave,
  saving,
}: {
  groups: PartnerItemGroup[];
  market: Record<string, MarketRef>;
  rules: Record<string, PricingRuleRow>;
  partnerKey: string | null;
  selected: Set<string>;
  onToggle: (itemId: string) => void;
  onToggleAll: () => void;
  onSave: (itemIds: string[], mode: LineMode, value: string, floor: string) => void;
  saving: boolean;
}) {
  // "Signaler un problème sur cette paire": wrong size on the box, wrong barcode, damaged pair… one open form at a time.
  const [reportFor, onReport] = useState<string | null>(null);
  const all = groups.length > 0 && groups.every((g) => selected.has(g.itemId));
  return (
    <div>
      <label className={cx("flex min-h-[44px] items-center gap-3 border-b px-4 py-2 text-xs font-medium sm:px-5", HAIRLINE, TEXT_MUTED)}>
        <input type="checkbox" checked={all} onChange={onToggleAll} aria-label="Tout sélectionner" className="h-5 w-5" />
        Tout sélectionner
      </label>
      <ul className={cx("divide-y", "divide-[#EEF0EE] dark:divide-slate-800")} aria-label="Vos prix par modèle et pointure">
        {groups.map((group) => {
          const m = market[group.itemId];
          const singleNet = group.minSellerNet && group.minSellerNet === group.maxSellerNet ? group.minSellerNet : null;
          return (
            <li key={group.itemId} className={cx("grid gap-3 px-4 py-3.5 sm:px-5 2xl:grid-cols-[minmax(0,1fr)_auto] 2xl:items-start", selected.has(group.itemId) && "bg-[#E6F9EB]/50 dark:bg-[#02C73A]/5")}>
              <div className="flex min-w-0 items-start gap-3">
                <input type="checkbox" checked={selected.has(group.itemId)} onChange={() => onToggle(group.itemId)} aria-label={`Sélectionner ${productTitle(group.itemBrand, group.itemName)}`} className="mt-3 h-5 w-5 shrink-0" />
                <ProductThumb src={group.itemImageUrl} size="md" />
                <div className="min-w-0 flex-1">
                  <div className={cx("line-clamp-2 break-words text-sm font-medium", TEXT)}>{productTitle(group.itemBrand, group.itemName)}</div>
                  <div className={cx("text-xs", TEXT_FAINT)}>
                    EU {group.itemSizeLabel?.replace(/^EU\s*/i, "") ?? "—"} · {pairs(group.quantity)}
                    {group.itemStyleCode ? ` · ${group.itemStyleCode}` : ""}
                  </div>
                  <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-0.5 text-xs">
                    <span className={TEXT_FAINT}>
                      Plus bas :{" "}
                      {m ? (
                        <>
                          <Money amount={m.lowest.toFixed(2)} currency={m.currency} className={cx("font-medium", TEXT)} /> ({sourceLabel(m.providerKey, partnerKey)}{m.matchedBy === "STYLE_SIZE" ? ", même modèle et pointure" : ""})
                        </>
                      ) : (
                        "aucun prix trouvé"
                      )}
                    </span>
                    <span className={TEXT_FAINT}>
                      Net pour moi :{" "}
                      <span className="font-semibold text-[#017723] dark:text-[#5BE584]">
                        {group.minSellerNet ? <MoneyRange min={group.minSellerNet} max={group.maxSellerNet} currency={group.currency} className="inline-flex" /> : group.minPublicPrice ? "à préciser" : NO_PRICE_LABEL}
                      </span>
                    </span>
                  </div>
                </div>
              </div>
              <div className="min-w-0 2xl:w-[700px]">
                <PriceLine itemIds={[group.itemId]} lowest={m?.lowest ?? null} rule={rules[group.itemId]} currentNet={singleNet} disabled={saving} onSave={onSave} />
                <div className="mt-1.5 flex justify-end">
                  <button type="button" onClick={() => onReport(reportFor === group.itemId ? null : group.itemId)} className={cx("text-xs underline", TEXT_FAINT, "hover:text-[#141A16] dark:hover:text-slate-100")}>
                    {reportFor === group.itemId ? "Fermer" : "Signaler un problème sur cette paire"}
                  </button>
                </div>
                {reportFor === group.itemId ? (
                  <div className={cx("mt-2 rounded-lg border p-3", HAIRLINE)}>
                    <RequestForm key={group.itemId} group={group} types={["DISCREPANCY", "OTHER"]} defaultType="DISCREPANCY" onCreated={() => onReport(null)} onCancel={() => onReport(null)} />
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ChannelsPanel({ channels, reason }: { channels: ChannelView[] | undefined; reason: string | null }) {
  const baseId = useId();
  const active = (channels ?? []).filter((c) => c.active).length;
  return (
    <Card as="section" flush aria-labelledby="channels">
      <div className="p-4 sm:p-5">
        <CardHeader
          id="channels"
          title="Canaux de vente"
          description={reason ?? "Où vos paires avec un prix sont publiées."}
          action={<Chip tone={active > 0 ? "green" : "neutral"}>{active > 0 ? `${active} actif${active > 1 ? "s" : ""}` : "Non actifs"}</Chip>}
        />
      </div>
      <ul className={cx("divide-y border-t", HAIRLINE, "divide-[#EEF0EE] dark:divide-slate-800")}>
        {(channels ?? []).map((channel) => {
          const reasonId = `${baseId}-${channel.id}`;
          return (
            <li key={channel.id} className="flex items-start gap-3 px-4 py-3.5 sm:px-5">
              <span
                className={cx(
                  "mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
                  channel.active ? "bg-[#E6F9EB] text-[#017723] dark:bg-[#02C73A]/10 dark:text-[#5BE584]" : "bg-[#F2F4F2] text-[#8A948D] dark:bg-slate-800 dark:text-slate-500"
                )}
              >
                <StoreIcon size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={cx("text-sm font-medium", channel.active ? "" : TEXT_MUTED)}>{channel.name}</span>
                  <Chip tone={channel.active ? "green" : "neutral"}>{channel.active ? "Actif" : "Non actif"}</Chip>
                </div>
                <p id={reasonId} className={cx("mt-1 text-xs leading-5", TEXT_MUTED)}>
                  {channel.note}
                </p>
              </div>
              <div className="shrink-0 pt-1">
                <DisabledSwitch label={`Publication sur ${channel.name}`} reasonId={reasonId} on={channel.active} />
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function PricesScreen() {
  const { partner, summary, refreshSummary } = usePartnerPortal();
  const searchId = useId();
  const [term, setTerm] = useState("");
  const [priced, setPriced] = useState<"ALL" | "PRICED" | "UNPRICED">("ALL");
  const search = useDebounced(term.trim(), 300);

  const [groups, setGroups] = useState<PartnerItemGroup[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const requestSeq = useRef(0);
  const [market, setMarket] = useState<Record<string, MarketRef>>({});
  const [rules, setRules] = useState<Record<string, PricingRuleRow>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  // The confirmation goes away by itself: saving a price is not an event to dismiss.
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3500);
    return () => clearTimeout(t);
  }, [flash]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    partnerApi
      .unitGroups({ search: search || undefined, priced: priced === "ALL" ? undefined : priced, limit: PAGE_SIZE })
      .then((page) => {
        if (seq !== requestSeq.current) return;
        setGroups(page.items);
        setHasMore(page.hasMore);
      })
      .catch((err) => {
        if (seq === requestSeq.current) setError(errorMessage(err));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [search, priced, reloadTick]);

  const loadMore = useCallback(async () => {
    const seq = requestSeq.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await partnerApi.unitGroups({ search: search || undefined, priced: priced === "ALL" ? undefined : priced, limit: PAGE_SIZE, offset: groups.length });
      if (seq !== requestSeq.current) return;
      setGroups((prev) => [...prev, ...page.items]);
      setHasMore(page.hasMore);
    } catch (err) {
      if (seq === requestSeq.current) setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }, [search, priced, groups.length]);

  // Market reference + automatic rules for the models on screen. Asking for the market also brings the automatic
  // prices up to date, so the rules are read after it.
  // Keyed on the models on screen, not on their prices: a saved price patches the list without asking the market again.
  const idsKey = groups.map((g) => g.itemId).join(",");
  useEffect(() => {
    const ids = idsKey ? idsKey.split(",") : [];
    if (ids.length === 0) return;
    let live = true;
    (async () => {
      const m = await partnerApi.marketPrices(ids).catch(() => ({}) as Record<string, MarketRef>);
      const r = await partnerApi.priceRules(ids).catch(() => ({}) as Record<string, PricingRuleRow>);
      if (!live) return;
      setMarket((prev) => ({ ...prev, ...m }));
      setRules((prev) => ({ ...Object.fromEntries(Object.entries(prev).filter(([id]) => !ids.includes(id))), ...r }));
    })();
    return () => {
      live = false;
    };
  }, [idsKey]);

  /**
   * A price is saved in the background: the line shows its new net at once from the server's answer, the other
   * lines stay editable, and the list is never read again for it (owner, 2026-12-18: « fluide, qu'ils n'y pensent pas »).
   * Only a bulk change (several models at once) holds the bulk bar until it is done.
   */
  const saveLine = async (itemIds: string[], mode: LineMode, value: string, floor: string) => {
    const bulk = itemIds.length > 1;
    if (bulk) setSaving(true);
    setError(null);
    try {
      const r = await partnerApi.applyPrices({ itemIds, mode, value, floor: mode.startsWith("UNDERCUT") ? floor : undefined });
      const done = new Map(r.lines.filter((l) => l.newPublicPrice !== null).map((l) => [l.itemId, l]));
      setGroups((prev) =>
        prev.map((g) => {
          const l = done.get(g.itemId);
          return l ? { ...g, minPublicPrice: l.newPublicPrice, maxPublicPrice: l.newPublicPrice, minSellerNet: l.newSellerNet, maxSellerNet: l.newSellerNet } : g;
        })
      );
      setRules((prev) => {
        const next = { ...prev };
        for (const id of done.keys()) {
          if (mode === "UNDERCUT_CHF" || mode === "UNDERCUT_PCT") next[id] = { itemId: id, mode, amount: value, floor: floor || "0" };
          else delete next[id];
        }
        return next;
      });
      const skipped = r.lines.filter((l) => l.skipped);
      setFlash(
        r.updated > 0
          ? `Enregistré : ${r.updated} modèle${r.updated > 1 ? "s" : ""}${skipped.length ? ` (${skipped.length} sans prix du marché, inchangé${skipped.length > 1 ? "s" : ""})` : ""}.`
          : skipped[0]
            ? `Inchangé : ${skipped[0].skipped}.`
            : "Rien à modifier."
      );
      if (bulk) setSelected(new Set());
      refreshSummary();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (bulk) setSaving(false);
    }
  };

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setSelected((prev) => (groups.every((g) => prev.has(g.itemId)) ? new Set() : new Set(groups.map((g) => g.itemId))));

  const stale = loading && groups.length > 0;

  return (
    <div className="space-y-5">
      <PageHeader title="Mes prix" description="Vous fixez le prix de vos paires ; ce qui vous revient est recalculé tout de suite." />

      <Notice tone="info" title="Comment ça marche">
        Pour chaque modèle, choisissez : <strong className="font-semibold">Je reçois</strong> (le montant net voulu), <strong className="font-semibold">Prix de vente</strong> (votre net estimé s'affiche : prix moins la commission de Resell) ou{" "}
        <strong className="font-semibold">Auto</strong> (sous le prix le plus bas, jamais de plus de 30 %). Cochez plusieurs modèles pour leur donner la même règle.
      </Notice>
      {flash ? (
        <Notice tone="success" action={<Button size="sm" variant="ghost" onClick={() => setFlash(null)}>Fermer</Button>}>
          {flash}
        </Notice>
      ) : null}

      {summary ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          <KpiTile
            label="Paires avec prix"
            value={
              <>
                {formatCount(summary.pricedUnits)}
                <span className="text-lg font-medium text-[#8A948D] dark:text-slate-500"> / {formatCount(summary.held)}</span>
              </>
            }
            hint="Paires en dépôt dont le prix est défini"
          />
          <KpiTile
            label="Valeur au prix public"
            unavailable={summary.publicValue.length === 0}
            value={
              summary.publicValue.length > 0 ? (
                <span className="flex flex-col">
                  {summary.publicValue.map((v) => (
                    <Money key={v.currency} amount={v.amount} currency={v.currency} />
                  ))}
                </span>
              ) : (
                "—"
              )
            }
            hint={summary.pricedUnits > 0 ? `Sur ${pairs(summary.pricedUnits)} avec prix` : "Aucun prix défini pour l'instant."}
          />
          <KpiTile
            label="Payout (net pour moi)"
            unavailable={summary.payoutValue.length === 0}
            value={
              summary.payoutValue.length > 0 ? (
                <span className="flex flex-col">
                  {summary.payoutValue.map((v) => (
                    <Money key={v.currency} amount={v.amount} currency={v.currency} />
                  ))}
                </span>
              ) : (
                "—"
              )
            }
            hint={summary.payoutValue.length > 0 ? `Ce que vous recevez si tout se vend au prix affiché (${pairs(summary.payoutValue.reduce((n, v) => n + v.units, 0))})` : "Aucun net calculé pour l'instant."}
            className="col-span-2 lg:col-span-1"
          />
        </div>
      ) : null}

      {selected.size > 0 ? (
        <Card as="section" aria-label="Modifier les modèles cochés">
          <div className="flex flex-col gap-3">
            <span className={cx("text-sm font-semibold", TEXT)}>
              {selected.size} modèle{selected.size > 1 ? "s" : ""} coché{selected.size > 1 ? "s" : ""}
            </span>
            <PriceLine bulk itemIds={[...selected]} rule={undefined} currentNet={null} disabled={saving} onSave={(ids, m, v, f) => void saveLine(ids, m, v, f)} />
            <Button variant="ghost" onClick={() => setSelected(new Set())} className="self-start">
              Décocher
            </Button>
          </div>
        </Card>
      ) : null}

      <Card as="section" flush aria-labelledby="price-list">
        <div className={cx("flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-5", HAIRLINE)}>
          <h2 id="price-list" className={cx("text-[15px] font-semibold", TEXT)}>
            Vos prix par modèle et pointure
          </h2>
          <div role="group" aria-label="Filtrer par prix" className="flex w-full overflow-hidden rounded-lg border border-[#D9DDD9] text-[13px] sm:w-auto dark:border-slate-700">
            {([
              ["ALL", "Tous"],
              ["UNPRICED", "Sans prix"],
              ["PRICED", "Avec prix"],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={priced === id}
                onClick={() => setPriced(id)}
                className={cx("min-h-[44px] flex-1 whitespace-nowrap px-3 font-medium sm:min-h-[36px]", priced === id ? "bg-[#02C73A] text-[#04220D]" : "bg-white text-[#141A16] hover:bg-[#F7F8F7] dark:bg-slate-900 dark:text-slate-100")}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="relative w-full sm:w-72">
            <label htmlFor={searchId} className="sr-only">
              Rechercher un modèle
            </label>
            <SearchIcon size={16} className={cx("pointer-events-none absolute left-3 top-1/2 -translate-y-1/2", TEXT_FAINT)} />
            <input
              id={searchId}
              type="search"
              value={term}
              onChange={(event) => setTerm(event.target.value)}
              placeholder="Modèle, référence fabricant ou GTIN"
              autoComplete="off"
              className={cx(INPUT, "min-h-[44px] pl-9 text-base sm:min-h-0 sm:text-sm")}
            />
          </div>
        </div>

        {error ? (
          <div className="p-4">
            <Notice
              tone="error"
              action={
                <Button size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                  Réessayer
                </Button>
              }
            >
              {error}
            </Notice>
          </div>
        ) : null}

        {loading && groups.length === 0 ? (
          <SkeletonRows />
        ) : groups.length === 0 && !error ? (
          search ? (
            <EmptyState compact icon={<SearchIcon size={20} />} title="Aucun modèle ne correspond">
              Essayez avec la référence fabricant ou le GTIN.
            </EmptyState>
          ) : (
            <EmptyState icon={<TagIcon size={20} />} title="Aucune paire en dépôt pour l'instant">
              Les prix de vos paires apparaîtront ici dès que l'entrepôt aura enregistré vos paires et que les prix auront été définis.
            </EmptyState>
          )
        ) : (
          <div className={cx("transition-opacity", stale && "opacity-60")} aria-busy={stale || undefined}>
            <PriceTable groups={groups} market={market} rules={rules} partnerKey={partner?.key ?? null} selected={selected} onToggle={toggle} onToggleAll={toggleAll} onSave={(ids, m, v, f) => void saveLine(ids, m, v, f)} saving={saving} />
          </div>
        )}

        {hasMore && groups.length > 0 ? (
          <div className={cx("border-t p-3 text-center", HAIRLINE)}>
            <Button onClick={() => void loadMore()} busy={loadingMore}>
              {loadingMore ? "Chargement…" : "Afficher plus"}
            </Button>
          </div>
        ) : null}
      </Card>

      <ChannelsPanel channels={summary?.channels} reason={summary?.publishedReason ?? null} />

    </div>
  );
}

export default function PartnerPricesPage() {
  return (
    <StockModuleGate>
      <PricesScreen />
    </StockModuleGate>
  );
}
