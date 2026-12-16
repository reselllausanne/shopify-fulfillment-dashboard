"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import type { OwnPriceRow } from "@/lib/warehouse/ownPrices";
import { errorMessage, newOpKey, whGet, whPost } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { fmtDateTime, itemTitle } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, Segmented, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

const chf = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(2)} CHF`);

/**
 * Prices of our own pairs on the shelves (StockX stock and customer returns), one line per model and size. Without a
 * price of ours a pair sells at the catalogue price (the StockX-based price the Galaxus feed publishes); a price typed
 * here replaces it for every own pair of the line. Depositors' pairs are priced by the depositors themselves.
 */
type Only = "ALL" | "PRICED" | "UNPRICED" | "RETURNED";

export default function OwnPricesPage() {
  const wh = useWarehouse();
  const params = useSearchParams();
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  // `?only=RETURNED` comes from the overview's « Retours à repricer » block.
  const [only, setOnly] = useState<Only>(() => (["PRICED", "UNPRICED", "RETURNED"].includes(String(params.get("only"))) ? (params.get("only") as Only) : "ALL"));
  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  const list = useLoad<{ items: OwnPriceRow[]; total: number }>(
    () => whGet("own-prices", { search: term || undefined, only: only === "ALL" ? undefined : only, limit: 300 }),
    [term, only]
  );
  const [flash, setFlash] = useState<{ tone: "green" | "red"; text: string } | null>(null);

  const save = async (row: OwnPriceRow, value: string) => {
    const price = value.trim() === "" ? null : Number(value.replace(",", "."));
    if (price !== null && (!Number.isFinite(price) || price <= 0)) {
      setFlash({ tone: "red", text: "Prix invalide." });
      return;
    }
    if (price !== null && row.ourPrice !== null && Math.abs(price - row.ourPrice) < 0.005 && !row.mixed) return;
    if (price === null && row.ourPrice === null) return;
    try {
      const r = await whPost<{ units: number; publicPrice: number | null }>("own-prices/item", { opKey: newOpKey("op"), itemId: row.itemId, publicPrice: price === null ? null : String(price) });
      setFlash({
        tone: "green",
        text:
          r.publicPrice === null
            ? `${itemTitle(row.itemBrand, row.itemName)} ${row.itemSizeLabel ?? ""} : retour au prix catalogue (${r.units} paire${r.units > 1 ? "s" : ""}).`
            : `${itemTitle(row.itemBrand, row.itemName)} ${row.itemSizeLabel ?? ""} : ${chf(r.publicPrice)} sur ${r.units} paire${r.units > 1 ? "s" : ""}. Galaxus suit dans les minutes qui viennent.`,
      });
      void list.reload();
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    }
  };

  const items = list.data?.items ?? [];
  const priced = items.filter((i) => i.ourPrice !== null).length;
  return (
    <div className="space-y-4">
      <PageHeader
        title="Prix du stock"
        subtitle="Nos propres paires en rayon. Sans prix saisi, une paire part au prix catalogue (prix StockX du flux). Un prix saisi ici vaut pour toutes les paires de la ligne et remplace le prix catalogue sur les canaux. Une paire revenue d'un client demande un regard sur son prix : rien ne baisse tout seul."
      />
      <div className="flex flex-wrap items-center gap-3">
        <input className={inputCls + " w-72"} placeholder="Modèle, marque, code article ou code-barres" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Rechercher" />
        <Segmented<Only>
          value={only}
          onChange={setOnly}
          options={[
            { value: "ALL", label: "Toutes" },
            { value: "PRICED", label: "Avec notre prix" },
            { value: "UNPRICED", label: "Au prix catalogue" },
            { value: "RETURNED", label: "Retours à repricer" },
          ]}
        />
        {list.data ? (
          <span className="text-sm text-slate-500">
            {list.data.total} ligne{list.data.total > 1 ? "s" : ""} · {priced} avec notre prix
          </span>
        ) : null}
      </div>
      {flash ? <Notice tone={flash.tone === "green" ? "green" : "red"}>{flash.text}</Notice> : null}
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      <Card flush>
        {!list.data ? (
          list.loading ? <Loading /> : null
        ) : items.length === 0 ? (
          <EmptyState title="Aucune paire de notre stock">Les paires reçues pour notre compte apparaîtront ici.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Article</Th>
                  <Th>Taille</Th>
                  <Th className="text-right">Paires</Th>
                  <Th className="text-right">Prix catalogue</Th>
                  <Th className="text-right">Déposant le moins cher</Th>
                  <Th className="text-right">Notre prix</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <PriceRow key={r.itemId} row={r} readOnly={wh.readOnly} onSave={(v) => void save(r, v)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function PriceRow({ row, readOnly, onSave }: { row: OwnPriceRow; readOnly: boolean; onSave: (value: string) => void }) {
  const [value, setValue] = useState(row.ourPrice === null ? "" : row.ourPrice.toFixed(2));
  useEffect(() => setValue(row.ourPrice === null ? "" : row.ourPrice.toFixed(2)), [row.ourPrice]);
  const dirty = (value.trim() === "" ? null : Number(value.replace(",", "."))) !== row.ourPrice;
  const effective = row.ourPrice ?? row.catalogPrice;
  const undercut = row.partnerPrice !== null && effective !== null && row.partnerPrice < effective;
  return (
    <tr className={rowCls}>
      <Td>
        <div className="flex items-center gap-3">
          <Thumb src={row.itemImageUrl} size={40} />
          <div className="min-w-0">
            <div className="truncate font-medium text-slate-900 dark:text-slate-100">{itemTitle(row.itemBrand, row.itemName)}</div>
            <div className="font-mono text-xs text-slate-500">
              {row.itemStyleCode ?? ""}
              {row.gtin ? ` · ${row.gtin}` : ""}
              {row.lastReceivedAt ? ` · reçu ${fmtDateTime(row.lastReceivedAt)}` : ""}
            </div>
          </div>
        </div>
      </Td>
      <Td>{row.itemSizeLabel ?? "—"}</Td>
      <Td className="text-right tabular-nums">
        {row.present}
        {row.sellable < row.present ? <div className="text-xs text-amber-700">{row.present - row.sellable} pas en vente</div> : null}
        {row.returnedToPrice > 0 ? (
          <div className="mt-1">
            <Chip tone="amber">
              {row.returnedToPrice > 1 ? `${row.returnedToPrice} retours` : "Retour"} : prix à revoir{row.lastReturnedAt ? ` (${fmtDateTime(row.lastReturnedAt)})` : ""}
            </Chip>
          </div>
        ) : null}
      </Td>
      <Td className="text-right tabular-nums">
        {row.catalogPrice === null ? <Chip tone="amber">Aucun prix connu</Chip> : chf(row.catalogPrice)}
      </Td>
      <Td className="text-right tabular-nums">
        {row.partnerPrice === null ? <span className="text-slate-400">—</span> : chf(row.partnerPrice)}
        {undercut ? <div className="text-xs text-amber-700">Passe avant nous</div> : null}
      </Td>
      <Td className="text-right">
        <form
          className="flex items-center justify-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onSave(value);
          }}
        >
          <input
            className={inputCls + " w-28 text-right tabular-nums"}
            inputMode="decimal"
            placeholder={row.catalogPrice === null ? "CHF" : row.catalogPrice.toFixed(2)}
            value={value}
            disabled={readOnly}
            onChange={(e) => setValue(e.target.value)}
            aria-label={`Notre prix pour ${itemTitle(row.itemBrand, row.itemName)} ${row.itemSizeLabel ?? ""}`}
          />
          <Btn type="submit" variant={dirty ? "primary" : undefined} disabled={readOnly || !dirty}>
            {value.trim() === "" && row.ourPrice !== null ? "Retirer" : "OK"}
          </Btn>
        </form>
        {row.mixed ? <div className="mt-1 text-xs text-amber-700">Prix différents selon la paire</div> : null}
      </Td>
    </tr>
  );
}
