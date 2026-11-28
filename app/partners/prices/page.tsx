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
import { errorMessage, partnerApi, type MarketRef, type PartnerItemGroup, type PartnerPricingLine, type PartnerPricingMode } from "../_lib/api";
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

const MODES: { id: PartnerPricingMode; label: string; unit: string; hint: string; initial: string }[] = [
  { id: "MARKET", label: "M'aligner sur le marché", unit: "%", hint: "0 = au prix le plus bas trouvé ; -3 = 3 % moins cher ; 5 = 5 % plus cher.", initial: "0" },
  { id: "PERCENT", label: "Baisser / monter de…", unit: "%", hint: "-10 = 10 % moins cher que votre prix actuel.", initial: "-10" },
  { id: "FIXED", label: "Prix public fixe", unit: "CHF", hint: "Le même prix public pour tous les modèles choisis.", initial: "" },
  { id: "NET", label: "Net que je veux recevoir", unit: "CHF", hint: "Le prix public est calculé pour que vous receviez ce montant.", initial: "" },
];

const sourceLabel = (key: string | null) => (key ? key.replace(/^stx$/i, "StockX").toUpperCase() : "fournisseurs");

/** One price field per row: type a public price, press Entrée. The net is recomputed by the server. */
function PriceInput({ group, disabled, onSave }: { group: PartnerItemGroup; disabled: boolean; onSave: (itemId: string, value: string) => void }) {
  const current = group.minPublicPrice && group.minPublicPrice === group.maxPublicPrice ? Number(group.minPublicPrice).toFixed(2) : "";
  const [text, setText] = useState(current);
  useEffect(() => setText(current), [current]);
  const commit = () => {
    const v = text.trim().replace(",", ".");
    if (!v || v === current || !(Number(v) > 0)) return setText(current);
    onSave(group.itemId, v);
  };
  return (
    <input
      inputMode="decimal"
      value={text}
      disabled={disabled}
      placeholder={group.minPublicPrice ? `${Number(group.minPublicPrice).toFixed(0)}–${Number(group.maxPublicPrice).toFixed(0)}` : "Prix"}
      aria-label={`Prix public, ${productTitle(group.itemBrand, group.itemName)}, pointure ${group.itemSizeLabel ?? ""}`}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setText(current);
      }}
      className={cx(INPUT, "w-28 text-right tabular-nums")}
    />
  );
}

function PriceTable({
  groups,
  market,
  selected,
  onToggle,
  onToggleAll,
  onSave,
  saving,
}: {
  groups: PartnerItemGroup[];
  market: Record<string, MarketRef>;
  selected: Set<string>;
  onToggle: (itemId: string) => void;
  onToggleAll: () => void;
  onSave: (itemId: string, value: string) => void;
  saving: boolean;
}) {
  const all = groups.length > 0 && groups.every((g) => selected.has(g.itemId));
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">Vos prix par modèle et pointure</caption>
        <thead>
          <tr>
            <th scope="col" className={cx(TABLE_HEAD, "w-10")}>
              <input type="checkbox" checked={all} onChange={onToggleAll} aria-label="Tout sélectionner" className="h-4 w-4" />
            </th>
            <th scope="col" className={TABLE_HEAD}>Modèle</th>
            <th scope="col" className={TABLE_HEAD}>Pointure</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Paires</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Marché (le moins cher)</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Votre prix public</th>
            <th scope="col" className={cx(TABLE_HEAD, "text-right")}>Net pour vous</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const m = market[group.itemId];
            return (
              <tr key={group.itemId} className={cx("border-b last:border-b-0", HAIRLINE, selected.has(group.itemId) && "bg-[#E6F9EB]/50 dark:bg-[#02C73A]/5")}>
                <td className="px-4 py-2.5">
                  <input type="checkbox" checked={selected.has(group.itemId)} onChange={() => onToggle(group.itemId)} aria-label={`Sélectionner ${productTitle(group.itemBrand, group.itemName)}`} className="h-4 w-4" />
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center gap-3">
                    <ProductThumb src={group.itemImageUrl} />
                    <div className="min-w-0">
                      <div className={cx("max-w-[260px] truncate font-medium", TEXT)}>{productTitle(group.itemBrand, group.itemName)}</div>
                      <div className={cx("text-xs", TEXT_FAINT)}>{group.itemStyleCode ?? "Référence fabricant non renseignée"}</div>
                    </div>
                  </div>
                </td>
                <td className={cx("whitespace-nowrap px-4 py-2.5 tabular-nums", TEXT)}>{group.itemSizeLabel ?? "—"}</td>
                <td className={cx("px-4 py-2.5 text-right tabular-nums", TEXT)}>{formatCount(group.quantity)}</td>
                <td className="px-4 py-2.5 text-right">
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
                <td className="px-4 py-2.5 text-right">
                  <PriceInput group={group} disabled={saving} onSave={onSave} />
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

/** Bulk bar: choose a method for the selected models, look at the result, apply. */
function BulkPricing({
  groups,
  selected,
  onClear,
  onDone,
}: {
  groups: PartnerItemGroup[];
  selected: Set<string>;
  onClear: () => void;
  onDone: (message: string) => void;
}) {
  const [mode, setMode] = useState<PartnerPricingMode>("MARKET");
  const [value, setValue] = useState("0");
  const [lines, setLines] = useState<PartnerPricingLine[] | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const def = MODES.find((m) => m.id === mode)!;
  const ids = [...selected];
  const byId = new Map(groups.map((g) => [g.itemId, g]));

  // Any change of selection or method invalidates the shown result.
  useEffect(() => setLines(null), [mode, value, selected]);

  const run = async (kind: "preview" | "apply") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "preview") setLines((await partnerApi.previewPrices({ itemIds: ids, mode, value })).lines);
      else {
        const r = await partnerApi.applyPrices({ itemIds: ids, mode, value });
        onDone(`${r.updated} modèle${r.updated > 1 ? "s" : ""} mis à jour (${pairs(r.units)}).${r.lines.some((l) => l.skipped) ? ` ${r.lines.filter((l) => l.skipped).length} ignoré(s).` : ""}`);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  const ok = lines?.filter((l) => !l.skipped).length ?? 0;

  return (
    <Card as="section" aria-label="Modifier les prix sélectionnés">
      <div className="flex flex-wrap items-end gap-3">
        <div className={cx("text-sm font-semibold", TEXT)}>{selected.size} modèle{selected.size > 1 ? "s" : ""} sélectionné{selected.size > 1 ? "s" : ""}</div>
        <label className="flex flex-col gap-1 text-xs">
          <span className={TEXT_MUTED}>Méthode</span>
          <select
            value={mode}
            onChange={(e) => {
              const next = MODES.find((m) => m.id === e.target.value)!;
              setMode(next.id);
              setValue(next.initial);
            }}
            className={cx(INPUT, "min-w-[220px]")}
          >
            {MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className={TEXT_MUTED}>{def.unit === "%" ? "Écart (%)" : "Montant (CHF)"}</span>
          <input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} className={cx(INPUT, "w-28 text-right tabular-nums")} />
        </label>
        <Button onClick={() => void run("preview")} busy={busy === "preview"} disabled={!value.trim()}>
          Voir le résultat
        </Button>
        <Button variant="primary" onClick={() => void run("apply")} busy={busy === "apply"} disabled={!lines || ok === 0}>
          Appliquer à {ok || selected.size}
        </Button>
        <Button variant="ghost" onClick={onClear}>
          Désélectionner
        </Button>
      </div>
      <p className={cx("mt-2 text-xs", TEXT_MUTED)}>{def.hint}</p>
      {error ? <Notice tone="error" className="mt-3">{error}</Notice> : null}
      {lines ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={TABLE_HEAD}>Modèle</th>
                <th className={cx(TABLE_HEAD, "text-right")}>Avant</th>
                <th className={cx(TABLE_HEAD, "text-right")}>Marché</th>
                <th className={cx(TABLE_HEAD, "text-right")}>Nouveau prix</th>
                <th className={cx(TABLE_HEAD, "text-right")}>Net pour vous</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => {
                const g = byId.get(l.itemId);
                return (
                  <tr key={l.itemId} className={cx("border-b last:border-b-0", HAIRLINE)}>
                    <td className={cx("px-4 py-2", TEXT)}>
                      {g ? `${productTitle(g.itemBrand, g.itemName)} · ${g.itemSizeLabel ?? "—"}` : l.itemId}
                      <span className={cx("ml-2 text-xs", TEXT_FAINT)}>{pairs(l.units)}</span>
                    </td>
                    <td className="px-4 py-2 text-right"><Money amount={l.currentPublicPrice} currency="CHF" /></td>
                    <td className="px-4 py-2 text-right"><Money amount={l.market === null ? null : l.market.toFixed(2)} currency="CHF" /></td>
                    {l.skipped ? (
                      <td colSpan={2} className={cx("px-4 py-2 text-right text-xs", TEXT_FAINT)}>Inchangé : {l.skipped}</td>
                    ) : (
                      <>
                        <td className={cx("px-4 py-2 text-right font-semibold", TEXT)}><Money amount={l.newPublicPrice} currency="CHF" /></td>
                        <td className="px-4 py-2 text-right font-semibold text-[#017723] dark:text-[#5BE584]"><Money amount={l.newSellerNet} currency="CHF" emptyHint="Net à préciser" /></td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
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
  const search = useDebounced(term.trim(), 300);

  const [groups, setGroups] = useState<PartnerItemGroup[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const requestSeq = useRef(0);
  const [market, setMarket] = useState<Record<string, MarketRef>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    partnerApi
      .unitGroups({ search: search || undefined, limit: PAGE_SIZE })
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
  }, [search, reloadTick]);

  const loadMore = useCallback(async () => {
    const seq = requestSeq.current;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await partnerApi.unitGroups({ search: search || undefined, limit: PAGE_SIZE, offset: groups.length });
      if (seq !== requestSeq.current) return;
      setGroups((prev) => [...prev, ...page.items]);
      setHasMore(page.hasMore);
    } catch (err) {
      if (seq === requestSeq.current) setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }, [search, groups.length]);

  // Market reference for the models on screen (read-only, from our own tables).
  useEffect(() => {
    const ids = groups.map((g) => g.itemId);
    if (ids.length === 0) return;
    let live = true;
    partnerApi
      .marketPrices(ids)
      .then((m) => live && setMarket((prev) => ({ ...prev, ...m })))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [groups]);

  const afterChange = (message: string) => {
    setFlash(message);
    setSelected(new Set());
    setReloadTick((t) => t + 1);
    refreshSummary();
  };

  const saveOne = async (itemId: string, value: string) => {
    setSaving(true);
    setError(null);
    try {
      const r = await partnerApi.applyPrices({ itemIds: [itemId], mode: "FIXED", value });
      setFlash(`Prix enregistré (${pairs(r.units)}).`);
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
        Tapez un prix public dans la ligne d'un modèle, puis Entrée. Pour plusieurs modèles à la fois, cochez-les : vous pouvez{" "}
        <strong className="font-semibold">vous aligner sur le prix le plus bas du marché</strong>, baisser ou monter de quelques %, fixer un prix, ou
        indiquer le <strong className="font-semibold">net que vous voulez recevoir</strong>. Le net tient compte de la commission et des frais de votre accord de dépôt.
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
            label="Publiées sur les canaux"
            value="—"
            unavailable
            hint={summary.publishedReason}
            className="col-span-2 lg:col-span-1"
          />
        </div>
      ) : null}

      {selected.size > 0 ? <BulkPricing groups={groups} selected={selected} onClear={() => setSelected(new Set())} onDone={afterChange} /> : null}

      <Card as="section" flush aria-labelledby="price-list">
        <div className={cx("flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 sm:px-5", HAIRLINE)}>
          <h2 id="price-list" className={cx("text-[15px] font-semibold", TEXT)}>
            Vos prix par modèle et pointure
          </h2>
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
            <PriceTable groups={groups} market={market} selected={selected} onToggle={toggle} onToggleAll={toggleAll} onSave={(id, v) => void saveOne(id, v)} saving={saving} />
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
