"use client";

import { useEffect, useState } from "react";
import type { AubonneOpportunities } from "@/lib/aubonne/opportunity";
import { Card } from "@/components/ui/card";
import { BoughtAtAubonne } from "./BoughtAtAubonne";
import { BuyerWaitNote } from "./BuyerWaitNote";
import { NotHereButton } from "./NotHereButton";

type Waiting = AubonneOpportunities["openOrders"][number];

/** On « À traiter »: the orders nobody has bought that sit on the shelf at the Aubonne Nike store. */
export function AubonneWaitingCard() {
  const [orders, setOrders] = useState<Waiting[] | null>(null);

  useEffect(() => {
    let stop = false;
    fetch("/api/aubonne/opportunities", { cache: "no-store" })
      .then((res) => res.json())
      .then((json) => {
        if (!stop && json.ok) setOrders(json.openOrders as Waiting[]);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, []);

  if (!orders) return null;
  return (
    <Card className="mb-6">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
        <span className="font-medium">Disponible à Aubonne ({orders.length})</span>
        <span className="text-muted-foreground">vendu, pas encore acheté, en rayon chez Nike</span>
        <a href="/aubonne" className="ml-auto underline">
          Liste de visite
        </a>
        <a href="/aubonne/scanner" className="underline">
          Scanner
        </a>
      </div>
      {orders.length === 0 ? (
        <div className="px-4 py-3 text-sm text-muted-foreground">Aucune commande en attente n&apos;est en rayon à Aubonne.</div>
      ) : (
        <ul className="divide-y">
          {orders.map((o) => (
            <li key={`${o.channel}-${o.ref}-${o.gtin}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <div className="min-w-0 flex-1 basis-64">
                <div className="text-sm font-medium">
                  {o.name ?? o.styleColor} · EU {o.sizeEu ?? o.size ?? "?"}
                </div>
                <div className="text-xs text-muted-foreground">
                  {o.channel === "GALAXUS" ? "Galaxus" : "Shopify"} {o.ref} · {o.styleColor} · stock Nike {o.level}
                  {o.deadline ? ` · à livrer avant le ${new Date(o.deadline).toLocaleDateString("fr-CH")}` : ""}
                  {o.netChf != null ? ` · rentable sous ${Math.floor(o.netChf)} CHF` : ""}
                </div>
                <BuyerWaitNote until={o.buyerWaitsUntil} shopify={o.channel === "SHOPIFY"} pending={o.checkStatus === "pending"} />
              </div>
              {o.lineId ? (
                <div className="flex flex-wrap items-center gap-2">
                  <BoughtAtAubonne lineId={o.lineId} />
                  {o.checkStatus === "pending" ? <NotHereButton lineId={o.lineId} onDone={() => setOrders((cur) => cur?.filter((x) => x.lineId !== o.lineId) ?? cur)} /> : null}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">Commande Shopify : à saisir sur la page Shopify</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
