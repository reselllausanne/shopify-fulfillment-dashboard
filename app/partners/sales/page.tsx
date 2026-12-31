"use client";

import { ButtonLink } from "../_components/Button";
import { Card, CardHeader } from "../_components/Card";
import { EmptyState } from "../_components/EmptyState";
import { BoxIcon, ReceiptIcon, WalletIcon } from "../_components/icons";
import { KpiTile } from "../_components/KpiTile";
import { PageHeader } from "../_components/PageHeader";
import { StatusChip } from "../_components/StatusChip";
import { StockModuleGate } from "../_components/StockModuleGate";
import { TEXT_MUTED, cx } from "../_components/ui";
import { errorMessage, partnerApi } from "../_lib/api";
import { formatDate, pairs, productTitle } from "../_lib/format";
import { useApi } from "../_lib/useApi";
import { BalanceTab, SalesTab } from "../_components/PayoutPanels";
import { payoutsApi } from "../_lib/payoutsApi";

const NO_PAYOUT_REASON = "Les montants des versements ne sont pas encore calculés ici.";

// No payout is computed for stock in deposit at this stage: the tiles never show an amount.
const WALLET_TILES = ["Solde", "Disponible", "En attente"];

/** Sold, order arrived, parcel not gone yet: shown from the order on (rule of 2026-12-25), the amount comes at shipping. */
function PreparingSales() {
  const sales = useApi(() => partnerApi.sales(), []);
  const items = (sales.data?.items ?? []).filter((s) => s.pending);
  if (items.length === 0) return null;
  return (
    <Card as="section" aria-labelledby="sales-preparing">
      <CardHeader id="sales-preparing" title={`${pairs(items.length)} vendue${items.length > 1 ? "s" : ""}, en préparation`} description="La commande est arrivée : la paire est à vous. Le montant s'ajoute à vos ventes dès l'expédition." />
      <ul className="mt-2 divide-y divide-slate-200 dark:divide-slate-800">
        {items.map((sale) => (
          <li key={sale.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium">{productTitle(sale.itemBrand, sale.itemName)}</p>
              <p className={cx("text-xs", TEXT_MUTED)}>
                {[sale.itemSizeLabel ? `Pointure ${sale.itemSizeLabel}` : null, sale.shortRef, sale.channel ? `${sale.channel}${sale.orderDate ? `, commande du ${sale.orderDate}` : ""}` : null]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <StatusChip status="RESERVED" />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Payouts open: the amounts (sold, commission deducted, net) and the balance, the same figures as Solde. */
function PaidSalesScreen() {
  return (
    <div className="space-y-5">
      <PageHeader
        title="Ventes et versements"
        description="Chaque paire vendue, ce qu'il vous revient une fois la commission déduite, et le prochain versement (toutes les deux semaines)."
      />
      <PreparingSales />
      <BalanceTab />
      <SalesTab />
      <p className={cx("text-sm", TEXT_MUTED)}>
        Relevés, factures et coordonnées bancaires :{" "}
        <ButtonLink href="/partners/solde" icon={<ReceiptIcon size={17} />}>
          Solde et versements
        </ButtonLink>
      </p>
    </div>
  );
}

function SalesScreen() {
  const open = useApi(() => payoutsApi.enabled(), []);
  const sales = useApi(() => partnerApi.sales(), [open.data], open.data === false);
  const items = sales.data?.items ?? [];
  if (open.data === null && !open.error) return <p className={cx("text-sm", TEXT_MUTED)}>Chargement…</p>;
  if (open.data === true) return <PaidSalesScreen />;

  return (
    <div className="space-y-5">
      <PageHeader title="Ventes et versements" description="Les ventes de votre stock en dépôt et ce qui vous est versé." />

      <section aria-labelledby="wallet">
        <h2 id="wallet" className="sr-only">
          Versements
        </h2>
        <div className="grid gap-3 sm:grid-cols-3">
          {WALLET_TILES.map((label) => (
            <KpiTile key={label} label={label} value="—" unavailable hint={NO_PAYOUT_REASON} />
          ))}
        </div>
      </section>

      <Card as="section" aria-label="Ventes de votre stock en dépôt">
        {sales.error ? (
          <p role="alert" className="text-sm">
            {errorMessage(sales.error)}
          </p>
        ) : !sales.data ? (
          <p className={cx("text-sm", TEXT_MUTED)}>Chargement…</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<WalletIcon size={22} />}
            title="Aucune vente de votre stock en dépôt pour l'instant"
            action={
              <ButtonLink href="/partners/stock" icon={<BoxIcon size={17} />}>
                Voir mon stock
              </ButtonLink>
            }
          >
            Chaque vente apparaîtra ici.
          </EmptyState>
        ) : (
          <>
            <p className="text-sm font-medium">{pairs(items.length)} vendue{items.length > 1 ? "s" : ""}</p>
            <ul className="mt-2 divide-y divide-slate-200 dark:divide-slate-800">
              {items.map((sale) => (
                <li key={sale.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{productTitle(sale.itemBrand, sale.itemName)}</p>
                    <p className={cx("text-xs", TEXT_MUTED)}>
                      {[
                        sale.itemSizeLabel ? `Pointure ${sale.itemSizeLabel}` : null,
                        sale.shortRef,
                        sale.channel ? `${sale.channel}, commande du ${sale.orderDate}` : `Sortie le ${formatDate(sale.soldAt)}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <StatusChip status={sale.pending ? "RESERVED" : "SOLD"} />
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <Card as="section" aria-labelledby="sales-dropshipping">
        <CardHeader
          id="sales-dropshipping"
          title="Votre activité dropshipping"
          description="Les ventes et les factures de votre catalogue dropshipping ne changent pas : elles restent dans la rubrique Factures."
          action={
            <ButtonLink href="/partners/invoices" icon={<ReceiptIcon size={17} />}>
              Voir mes factures
            </ButtonLink>
          }
        />
        <p className={cx("mt-2 text-xs", TEXT_MUTED)}>Cette page ne concerne que les paires confiées à notre entrepôt.</p>
      </Card>
    </div>
  );
}

export default function PartnerSalesPage() {
  return (
    <StockModuleGate>
      <SalesScreen />
    </StockModuleGate>
  );
}
