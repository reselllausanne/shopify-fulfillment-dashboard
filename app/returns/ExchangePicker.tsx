"use client";

import { useEffect, useMemo, useState } from "react";
import type { ReturnsCopy } from "@/app/returns/copy";
import { sortSizesForExchange } from "@/shopify/returns/exchangeSizeOrder";
import { unitPriceDelta } from "@/shopify/returns/refundPreference";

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
  title: string;
  imageUrl: string | null;
  price: number | null;
  variants: ExchangeSizeOption[];
};

type Mode = "size" | "other";

function deltaLabel(paid: number | null, price: number | null, copy: ReturnsCopy): string {
  const delta = unitPriceDelta(paid, price);
  if (delta == null || Math.abs(delta) < 0.005) return copy.priceDiffSame;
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
  const [mode, setMode] = useState<Mode>(sizeReason ? "size" : "size");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [openProduct, setOpenProduct] = useState<CatalogProduct | null>(null);

  useEffect(() => {
    if (sizeReason) setMode("size");
  }, [sizeReason, reason]);

  useEffect(() => {
    if (mode !== "other") return;
    const q = query.trim();
    if (q.length < 2) {
      setProducts([]);
      return;
    }
    const handle = window.setTimeout(() => {
      setSearching(true);
      void fetch("/api/shopify/returns/catalog-search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderNumber, email, q }),
      })
        .then((r) => r.json())
        .then((data) => {
          setProducts(Array.isArray(data?.products) ? data.products : []);
        })
        .catch(() => setProducts([]))
        .finally(() => setSearching(false));
    }, 280);
    return () => window.clearTimeout(handle);
  }, [mode, query, orderNumber, email]);

  const nearby = useMemo(
    () => sortSizesForExchange(sizeOptions ?? [], currentSize, reason),
    [sizeOptions, currentSize, reason]
  );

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
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setOpenProduct(null);
              }}
              placeholder={copy.catalogSearchPlaceholder}
              className="min-h-12 w-full rounded-sm border border-neutral-300 px-3 text-base outline-none focus:border-neutral-900"
            />
          </label>
          {searching ? <p className="text-sm text-neutral-500">{copy.catalogSearchLoading}</p> : null}
          {!searching && query.trim().length >= 2 && products.length === 0 ? (
            <p className="text-sm text-neutral-500">{copy.catalogSearchEmpty}</p>
          ) : null}
          <div className="space-y-2">
            {products.map((product) => (
              <button
                key={product.productId}
                type="button"
                onClick={() => setOpenProduct(product)}
                className={`flex w-full items-center gap-3 rounded-sm border p-2 text-left ${
                  openProduct?.productId === product.productId ? "border-neutral-900" : "border-neutral-200"
                }`}
              >
                {product.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={product.imageUrl} alt="" className="h-14 w-14 object-contain" />
                ) : (
                  <span className="h-14 w-14 bg-neutral-100" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium leading-snug">{product.title}</span>
                  {product.price != null ? (
                    <span className="text-sm text-neutral-500">CHF {product.price.toFixed(2)}</span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
          {openProduct ? (
            <div>
              <p className="mb-2 text-sm font-medium">{copy.catalogPickSize}</p>
              <div className="flex flex-wrap gap-2">
                {sortSizesForExchange(openProduct.variants, currentSize, reason).map((opt) => {
                  const on = selectedVariantId === opt.variantId;
                  return (
                    <button
                      key={opt.variantId}
                      type="button"
                      onClick={() =>
                        onPick(opt.variantId, `${openProduct.title} · ${sizeText(opt)}`, opt.unitPrice)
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
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
