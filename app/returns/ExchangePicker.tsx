"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReturnsCopy } from "@/app/returns/copy";
import { sortSizesForExchange } from "@/shopify/returns/exchangeSizeOrder";
import { unitPriceDelta } from "@/shopify/returns/refundPreference";
import { EXCHANGE_OFFER_BELOW } from "@/shopify/returns/exchangeOffer";

export type ExchangeSizeOption = {
  variantId: string;
  sku: string | null;
  title: string | null;
  optionLabel: string | null;
  unitPrice: number | null;
  availableQuantity?: number | null;
};

type CatalogProduct = {
  productId: string;
  handle: string;
  title: string;
  imageUrl: string | null;
  price: number | null;
};

type Mode = "size" | "other";

function deltaLabel(paid: number | null, price: number | null, copy: ReturnsCopy): string {
  const delta = unitPriceDelta(paid, price);
  // Under 20 more is offered (shopify/returns/exchangeOffer.ts): the customer sees the same price.
  if (delta == null || Math.abs(delta) < 0.005 || (delta > 0 && delta < EXCHANGE_OFFER_BELOW)) return copy.priceDiffSame;
  if (delta > 0) return copy.priceDiffPlus.replace("{amount}", delta.toFixed(2));
  return copy.priceDiffMinus.replace("{amount}", Math.abs(delta).toFixed(2));
}

function sizeText(opt: ExchangeSizeOption): string {
  const raw = String(opt.optionLabel || opt.title || "").trim();
  return raw.replace(/^(taille|size|groesse|größe)\s*:\s*/i, "") || raw;
}

export function ExchangePicker({
  copy,
  reason,
  currentSize,
  paidUnit,
  orderNumber,
  email,
  sizeOptions,
  sizeLoading,
  selectedVariantId,
  onPick,
}: {
  copy: ReturnsCopy;
  reason: string;
  currentSize: string | null;
  paidUnit: number | null;
  orderNumber: string;
  email: string;
  sizeOptions: ExchangeSizeOption[] | undefined;
  sizeLoading: boolean;
  selectedVariantId: string | null;
  onPick: (variantId: string, label: string, unitPrice: number | null) => void;
}) {
  const sizeReason = reason === "SIZE_TOO_SMALL" || reason === "SIZE_TOO_LARGE";
  const [mode, setMode] = useState<Mode>("size");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [browseLoaded, setBrowseLoaded] = useState(false);
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [openHandle, setOpenHandle] = useState<string | null>(null);
  const [variantsByHandle, setVariantsByHandle] = useState<Record<string, ExchangeSizeOption[]>>({});
  const [variantsLoading, setVariantsLoading] = useState<Record<string, boolean>>({});
  // A request token so a slow earlier search never overwrites a newer one.
  const reqToken = useRef(0);
  const resultsByQuery = useRef(new Map<string, CatalogProduct[]>());

  useEffect(() => {
    if (sizeReason) setMode("size");
  }, [sizeReason, reason]);

  // The "other pair" tab: load the available catalogue once, then search as the customer types.
  useEffect(() => {
    if (mode !== "other") return;
    const typed = query.trim().toLowerCase();
    const q = typed.length >= 2 ? typed : "";
    const token = ++reqToken.current;
    const known = resultsByQuery.current.get(q);
    if (known) {
      setProducts(known);
      setSearching(false);
      if (!q) setBrowseLoaded(true);
      return;
    }
    setSearching(true);
    const run = () => {
      void fetch("/api/shopify/returns/catalog-search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderNumber, email, q }),
      })
        .then((r) => r.json())
        .then((data) => {
          const list: CatalogProduct[] = Array.isArray(data?.products) ? data.products : [];
          if (data?.success !== false) resultsByQuery.current.set(q, list);
          if (token !== reqToken.current) return;
          setProducts(list);
          if (!q) setBrowseLoaded(true);
        })
        .catch(() => {
          if (token === reqToken.current) setProducts([]);
        })
        .finally(() => {
          if (token === reqToken.current) setSearching(false);
        });
    };
    // Browse (empty query) fires at once; typing is debounced so autocomplete feels instant but light.
    const delay = q.length ? 200 : 0;
    const handle = window.setTimeout(run, delay);
    return () => window.clearTimeout(handle);
  }, [mode, query, orderNumber, email]);

  async function openCatalogProduct(product: CatalogProduct) {
    const next = openHandle === product.handle ? null : product.handle;
    setOpenHandle(next);
    if (!next || variantsByHandle[next] || variantsLoading[next]) return;
    setVariantsLoading((prev) => ({ ...prev, [next]: true }));
    try {
      const res = await fetch("/api/shopify/returns/catalog-search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderNumber, email, handle: next }),
      });
      const data = await res.json().catch(() => ({}));
      setVariantsByHandle((prev) => ({
        ...prev,
        [next]: Array.isArray(data?.variants) ? data.variants : [],
      }));
    } catch {
      setVariantsByHandle((prev) => ({ ...prev, [next]: [] }));
    } finally {
      setVariantsLoading((prev) => ({ ...prev, [next]: false }));
    }
  }

  const nearby = useMemo(
    () => sortSizesForExchange(sizeOptions ?? [], currentSize, reason),
    [sizeOptions, currentSize, reason]
  );

  const emptySearch = query.trim().length >= 2 && !searching && browseLoaded && products.length === 0;

  return (
    <div className="space-y-3">
      <p className="text-sm font-medium text-neutral-900">{copy.exchangeModeTitle}</p>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => setMode("size")}
          className={`min-h-12 rounded-sm px-3 text-sm font-semibold ${
            mode === "size" ? "bg-neutral-900 text-white" : "border border-neutral-300 bg-white"
          }`}
        >
          {copy.exchangeModeSize}
        </button>
        <button
          type="button"
          onClick={() => setMode("other")}
          className={`min-h-12 rounded-sm px-3 text-sm font-semibold ${
            mode === "other" ? "bg-neutral-900 text-white" : "border border-neutral-300 bg-white"
          }`}
        >
          {copy.exchangeModeOther}
        </button>
      </div>

      {mode === "size" ? (
        sizeLoading ? (
          <p className="text-sm text-neutral-500">{copy.replacementLoading}</p>
        ) : nearby.length === 0 ? (
          <p className="text-sm text-amber-800">{copy.replacementNoneOutOfStock}</p>
        ) : (
          <div>
            <p className="mb-2 text-sm text-neutral-600">{copy.replacementLabel}</p>
            <div className="flex flex-wrap gap-2">
              {nearby.map((opt) => {
                const on = selectedVariantId === opt.variantId;
                return (
                  <button
                    key={opt.variantId}
                    type="button"
                    onClick={() => onPick(opt.variantId, sizeText(opt), opt.unitPrice)}
                    className={`min-h-11 min-w-14 rounded-sm px-3 text-sm font-semibold ${
                      on ? "bg-neutral-900 text-white" : "border border-neutral-300 bg-white"
                    }`}
                  >
                    {sizeText(opt)}
                    <span className={`mt-0.5 block text-[11px] font-normal ${on ? "text-white/80" : "text-neutral-500"}`}>
                      {deltaLabel(paidUnit, opt.unitPrice, copy)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )
      ) : (
        <div className="space-y-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium">{copy.catalogSearchLabel}</span>
            <div className="relative">
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setOpenHandle(null);
                }}
                placeholder={copy.catalogSearchPlaceholder}
                autoComplete="off"
                className="min-h-12 w-full rounded-sm border border-neutral-300 px-3 pr-10 text-base outline-none focus:border-neutral-900"
              />
              {searching ? (
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-neutral-400">
                  {copy.catalogSearchLoading}
                </span>
              ) : null}
            </div>
          </label>

          <p className="text-xs text-neutral-500">
            {query.trim().length >= 2 ? copy.catalogResultsLabel : copy.catalogBrowseLabel}
          </p>

          {emptySearch ? <p className="text-sm text-neutral-500">{copy.catalogSearchEmpty}</p> : null}

          <div className="max-h-[22rem] space-y-2 overflow-y-auto pr-1">
            {products.map((product) => {
              const isOpen = openHandle === product.handle;
              const variants = variantsByHandle[product.handle];
              const loadingVariants = Boolean(variantsLoading[product.handle]);
              return (
                <div
                  key={product.handle}
                  className={`rounded-sm border ${isOpen ? "border-neutral-900" : "border-neutral-200"}`}
                >
                  <button
                    type="button"
                    onClick={() => void openCatalogProduct(product)}
                    className="flex w-full items-center gap-3 p-2 text-left"
                  >
                    {product.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={product.imageUrl}
                        alt=""
                        loading="lazy"
                        className="h-16 w-16 shrink-0 rounded-sm border border-neutral-100 bg-white object-contain p-1"
                      />
                    ) : (
                      <span className="h-16 w-16 shrink-0 rounded-sm bg-neutral-100" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium leading-snug">{product.title}</span>
                      {product.price != null ? (
                        <span className="text-sm text-neutral-500">CHF {product.price.toFixed(2)}</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 text-neutral-400">{isOpen ? "−" : "+"}</span>
                  </button>
                  {isOpen ? (
                    <div className="border-t border-neutral-100 p-3">
                      {loadingVariants ? (
                        <p className="text-sm text-neutral-500">{copy.replacementLoading}</p>
                      ) : variants && variants.length > 0 ? (
                        <div className="flex flex-wrap gap-2">
                          {sortSizesForExchange(variants, currentSize, reason).map((opt) => {
                            const on = selectedVariantId === opt.variantId;
                            return (
                              <button
                                key={opt.variantId}
                                type="button"
                                onClick={() =>
                                  onPick(opt.variantId, `${product.title} · ${sizeText(opt)}`, opt.unitPrice)
                                }
                                className={`min-h-11 min-w-14 rounded-sm px-3 text-sm font-semibold ${
                                  on ? "bg-neutral-900 text-white" : "border border-neutral-300 bg-white"
                                }`}
                              >
                                {sizeText(opt)}
                                <span className={`mt-0.5 block text-[11px] font-normal ${on ? "text-white/80" : "text-neutral-500"}`}>
                                  {deltaLabel(paidUnit, opt.unitPrice, copy)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-sm text-amber-800">{copy.replacementNoneOutOfStock}</p>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
