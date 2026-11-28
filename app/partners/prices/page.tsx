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

// Sales channels of Resell Lausanne. None is active for stock in deposit at this stage: every
// row is shown switched off, with its reason, and without any price.
const CHANNELS = [
  { id: "shop", name: "Boutique en ligne Resell Lausanne" },
  { id: "galaxus", name: "Galaxus" },
  { id: "decathlon", name: "Decathlon" },
];

const sourceLabel = (key: string | null) => (key && /^stx/i.test(key) ? "StockX" : "fournisseurs");

type LineMode = "FIXED" | "NET" | "UNDERCUT_CHF" | "UNDERCUT_PCT";
const LINE_MODES: { id: LineMode; label: string }[] = [
  { id: "FIXED", label: "Mon prix public" },
  { id: "NET", label: "Je veux recevoir" },
  { id: "UNDERCUT_CHF", label: "Auto : sous le plus bas (CHF)" },
  { id: "UNDERCUT_PCT", label: "Auto : sous le plus bas (%)" },
];

/**
 * The whole pricing of a model on ONE line: either my own price, or "stay X CHF / X % under the lowest market
 * price, never below my minimum". It saves by itself (Entrée, or leaving the line): no preview, no apply step.
 * The automatic prices then follow the market whenever the depositor opens this page.
 */
function PriceLine({
  itemIds,
  rule,
  currentPrice,
  disabled,
  onSave,
  bulk,
}: {
  itemIds: string[];
  rule: PricingRuleRow | undefined;
  currentPrice: string | null;
  disabled: boolean;
  onSave: (itemIds: string[], mode: LineMode, value: string, floor: string) => void;
  bulk?: boolean;
}) {
  const initial = rule ? { mode: rule.mode as LineMode, value: Number(rule.amount).toString(), floor: Number(rule.floor).toString() } : { mode: "FIXED" as LineMode, value: currentPrice ? Number(currentPrice).toFixed(2) : "", floor: "" };
  const [mode, setMode] = useState<LineMode>(initial.mode);
  const [value, setValue] = useState(initial.value);
  const [floor, setFloor] = useState(initial.floor);
  const key = `${initial.mode}|${initial.value}|${initial.floor}`;
  useEffect(() => {
    setMode(initial.mode);
    setValue(initial.value);
    setFloor(initial.floor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const auto = mode.startsWith("UNDERCUT");
  const valid = Number(value.replace(",", ".")) > 0 && (!auto || Number(floor.replace(",", ".")) > 0);
  const changed = mode !== initial.mode || value !== initial.value || floor !== initial.floor;
  const save = () => {
    if (!valid || !changed || disabled) return;
    onSave(itemIds, mode, value.trim().replace(",", "."), floor.trim().replace(",", "."));
  };
  return (
    <div
      className="flex flex-nowrap items-center justify-end gap-2"
      onBlur={(e) => {
        // Save when the focus leaves the whole line (not when moving between its fields).
        if (!bulk && !e.currentTarget.contains(e.relatedTarget as Node | null)) save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
      }}
    >
      <select
        value={mode}
        disabled={disabled}
        aria-label="Méthode de prix"
        onChange={(e) => {
          const next = e.target.value as LineMode;
          setMode(next);
          const wasAuto = mode.startsWith("UNDERCUT");
          const isAutoNext = next.startsWith("UNDERCUT");
          if (!isAutoNext && wasAuto) setValue(currentPrice && next === "FIXED" ? Number(currentPrice).toFixed(2) : "");
          if (isAutoNext && !wasAuto) setValue(next === "UNDERCUT_CHF" ? "1" : "2");
          if (next === "NET" && mode === "FIXED") setValue("");
        }}
        className={cx(INPUT, "w-56 shrink-0")}
      >
        {LINE_MODES.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <input
        inputMode="decimal"
        value={value}
        disabled={disabled}
        placeholder={auto ? (mode === "UNDERCUT_PCT" ? "− %" : "− CHF") : mode === "NET" ? "Net" : "Prix"}
        aria-label={auto ? "Écart sous le prix le plus bas" : mode === "NET" ? "Montant que je veux recevoir" : "Prix public"}
        onChange={(e) => setValue(e.target.value)}
        className={cx(INPUT, "w-24 shrink-0 text-right tabular-nums")}
      />
      {auto ? (
        <input
          inputMode="decimal"
          value={floor}
          disabled={disabled}
          placeholder="Prix min"
          aria-label="Prix minimum : je ne descends jamais en dessous"
          title="Prix minimum : je ne descends jamais en dessous"
          onChange={(e) => setFloor(e.target.value)}
          className={cx(INPUT, "w-24 shrink-0 text-right tabular-nums")}
        />
      ) : null}
      {bulk ? (
        <Button size="sm" variant="primary" disabled={!valid || disabled} onClick={save}>
          Appliquer
        </Button>
      ) : null}
    </div>
  );
}

function PriceTable({
  groups,
  market,
  rules,
  selected,
  onToggle,
  onToggleAll,
  onSave,
  saving,
}: {
  groups: PartnerItemGroup[];
  market: Record<string, MarketRef>;
  rules: Record<string, PricingRuleRow>;
  selected: Set<string>;
  onToggle: (itemId: string) => void;
  onToggleAll: () => void;
  onSave: (itemIds: string[], mode: LineMode, value: string, floor: string) => void;
  saving: boolean;
}) {
  const all = groups.length > 0 && groups.every((g) => selected.has(g.itemId));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1000px] border-collapse text-sm">
        <caption className="sr-only">Vos prix par modèle et pointure</caption>
        <thead>
          <tr>
            <th scope="col" className={cx(TABLE_HEAD, "w-10")}>
              <input type="checkbox" checked={all} onChange={onToggleAll} aria-label="Tout sélectionner" className="h-4 w-4" />
            </th>
            <th scope="col" className={TABLE_HEAD}>Modèle</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Paires</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Prix le plus bas</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Mon prix</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Prix affiché</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Net pour moi</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const m = market[group.itemId];
            const single = group.minPublicPrice && group.minPublicPrice === group.maxPublicPrice ? group.minPublicPrice : null;
            return (
              <tr key={group.itemId} className={cx("border-b last:border-b-0", HAIRLINE, selected.has(group.itemId) && "bg-[#E6F9EB]/50 dark:bg-[#02C73A]/5")}>
                <td className="px-4 py-2.5">
                  <input type="checkbox" checked={selected.has(group.itemId)} onChange={() => onToggle(group.itemId)} aria-label={`Sélectionner ${productTitle(group.itemBrand, group.itemName)}`} className="h-4 w-4" />
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center gap-3">
                    <ProductThumb src={group.itemImageUrl} />
                    <div className="min-w-0">
                      <div className={cx("max-w-[240px] truncate font-medium", TEXT)}>{productTitle(group.itemBrand, group.itemName)}</div>
                      <div className={cx("text-xs", TEXT_FAINT)}>
                        {group.itemStyleCode ?? "—"} · EU {group.itemSizeLabel?.replace(/^EU\s*/i, "") ?? "—"}
                      </div>
                    </div>
                  </div>
                </td>
                <td className={cx("px-4 py-2.5 text-right tabular-nums", TEXT)}>{formatCount(group.quantity)}</td>
                <td className="whitespace-nowrap px-4 py-2.5 text-right">
                  {m ? (
                    <>
                      <Money amount={m.lowest.toFixed(2)} currency={m.currency} className={cx("font-medium", TEXT)} />
                      <div className={cx("text-xs", TEXT_FAINT)}>
                        {m.offers} offre{m.offers > 1 ? "s" : ""} · {sourceLabel(m.providerKey)}
                      </div>
                    </>
                  ) : (
                    <span className={cx("text-xs", TEXT_FAINT)}>Aucun prix trouvé</span>
                  )}
                </td>
                <td className="min-w-[480px] px-4 py-2.5">
                  <PriceLine itemIds={[group.itemId]} rule={rules[group.itemId]} currentPrice={single} disabled={saving} onSave={onSave} />
                </td>
                <td className={cx("px-4 py-2.5 text-right font-semibold", TEXT)}>
                  <MoneyRange min={group.minPublicPrice} max={group.maxPublicPrice} currency={group.currency} emptyHint={NO_PRICE_LABEL} className="items-end" />
                </td>
                <td className="px-4 py-2.5 text-right font-semibold text-[#017723] dark:text-[#5BE584]">
                  <MoneyRange min={group.minSellerNet} max={group.maxSellerNet} currency={group.currency} emptyHint={group.minPublicPrice ? "Net à préciser" : NO_PRICE_LABEL} className="items-end" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ChannelsPanel({ reason }: { reason: string | null }) {
  const baseId = useId();
  return (
    <Card as="section" flush aria-labelledby="channels">
      <div className="p-4 sm:p-5">
        <CardHeader
          id="channels"
          title="Canaux de vente"
          description={reason ?? "Aucune publication sur un canal de vente n'est active pour le stock en dépôt à ce stade."}
          action={<Chip tone="neutral">Non actifs</Chip>}
        />
      </div>
      <ul className={cx("divide-y border-t", HAIRLINE, "divide-[#EEF0EE] dark:divide-slate-800")}>
        {CHANNELS.map((channel) => {
          const reasonId = `${baseId}-${channel.id}`;
          return (
            <li key={channel.id} className="flex items-start gap-3 px-4 py-3.5 sm:px-5">
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#F2F4F2] text-[#8A948D] dark:bg-slate-800 dark:text-slate-500">
                <StoreIcon size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={cx("text-sm font-medium", TEXT_MUTED)}>{channel.name}</span>
                  <Chip tone="neutral">Non actif</Chip>
                </div>
                <p id={reasonId} className={cx("mt-1 text-xs leading-5", TEXT_MUTED)}>
                  Publication sur {channel.name} : non active pour le stock en dépôt à ce stade. Prix sur ce canal : aucun, tant que la publication n'est pas
                  active.
                </p>
              </div>
              <div className="shrink-0 pt-1">
                <DisabledSwitch label={`Publication sur ${channel.name}`} reasonId={reasonId} />
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function PricesScreen() {
  const { summary, refreshSummary } = usePartnerPortal();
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
  useEffect(() => {
    const ids = groups.map((g) => g.itemId);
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
  }, [groups]);

  const saveLine = async (itemIds: string[], mode: LineMode, value: string, floor: string) => {
    setSaving(true);
    setError(null);
    try {
      const r = await partnerApi.applyPrices({ itemIds, mode, value, floor: mode.startsWith("UNDERCUT") ? floor : undefined });
      const skipped = r.lines.filter((l) => l.skipped);
      setFlash(
        r.updated > 0
          ? `Enregistré : ${r.updated} modèle${r.updated > 1 ? "s" : ""}${skipped.length ? ` (${skipped.length} sans prix du marché, inchangé${skipped.length > 1 ? "s" : ""})` : ""}.`
          : skipped[0]
            ? `Inchangé : ${skipped[0].skipped}.`
            : "Rien à modifier."
      );
      setSelected(new Set());
      setReloadTick((t) => t + 1);
      refreshSummary();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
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
      <PageHeader title="Mes prix" description="Vous fixez le prix public de vos paires ; ce qui vous revient est recalculé tout de suite." />

      <Notice tone="info" title="Comment ça marche">
        Sur chaque ligne : soit <strong className="font-semibold">votre prix</strong>, soit un <strong className="font-semibold">prix automatique</strong> : toujours sous le prix le plus bas du marché
        (de X CHF ou X %), avec un <strong className="font-semibold">prix minimum</strong> sous lequel vous ne descendez jamais. Entrée pour enregistrer ; le net
        est recalculé avec la commission de votre accord. Cochez plusieurs modèles pour leur donner la même règle.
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
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className={cx("text-sm font-semibold", TEXT)}>
              {selected.size} modèle{selected.size > 1 ? "s" : ""} coché{selected.size > 1 ? "s" : ""}
            </span>
            <PriceLine bulk itemIds={[...selected]} rule={undefined} currentPrice={null} disabled={saving} onSave={(ids, m, v, f) => void saveLine(ids, m, v, f)} />
            <Button variant="ghost" onClick={() => setSelected(new Set())}>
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
          <div role="group" aria-label="Filtrer par prix" className="flex overflow-hidden rounded-lg border border-[#D9DDD9] text-[13px] dark:border-slate-700">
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
                className={cx("min-h-[36px] px-3 font-medium", priced === id ? "bg-[#02C73A] text-[#04220D]" : "bg-white text-[#141A16] hover:bg-[#F7F8F7] dark:bg-slate-900 dark:text-slate-100")}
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
              className={cx(INPUT, "pl-9")}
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
            <PriceTable groups={groups} market={market} rules={rules} selected={selected} onToggle={toggle} onToggleAll={toggleAll} onSave={(ids, m, v, f) => void saveLine(ids, m, v, f)} saving={saving} />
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

      <ChannelsPanel reason={summary?.publishedReason ?? null} />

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
