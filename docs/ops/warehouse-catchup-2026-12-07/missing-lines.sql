-- Lecture seule. Lignes STX Galaxus ouvertes, non expédiées, avec unités manquantes (non liées).
-- Définition de « lié » = GalaxusStockxMatch non annulé/remboursé + GalaxusExternalBuy non annulé,
-- comme la file du buyer (linkedBuyBlocksNewPurchase). « Expédié » = ShipmentItem avec DELR envoyé ou UPLOADED.
-- Le bucket « stock » (never-buy) n'est PAS dans cette requête : il vient de
-- isClearlyNotStockxBuyable() (lib/stockxAutoCheckout/nonStockxBuyable.ts), appliqué ligne par ligne.
-- Prix : SupplierVariant.standardBuyPrice, jointure sur providerKey (STX_<gtin>), sans frais.
with ln as (
  select l.id lid, o."galaxusOrderId" gx, o."deliveryType" dt,
         (o."orderDate" at time zone 'Europe/Zurich')::date d,
         l."productName" pn, l.gtin, l."providerKey" pk, l.quantity q, l."unitNetPrice" up, l."lineNumber" ln_,
         coalesce((select sum(si.quantity)
                   from "ShipmentItem" si join "Shipment" s on s.id = si."shipmentId"
                   where si."orderId" = o.id
                     and (s."delrSentAt" is not null or s."delrStatus"::text = 'UPLOADED')
                     and right(lpad(regexp_replace(coalesce(si."gtin14", ''), '[^0-9]', '', 'g'), 14, '0'), 14)
                       = right(lpad(regexp_replace(coalesce(l.gtin, ''), '[^0-9]', '', 'g'), 14, '0'), 14)), 0) shipped,
         (select count(*) from "GalaxusStockxMatch" m
           where m."galaxusOrderLineId" = l.id and coalesce(m."stockxStatus", '') !~* 'cancel|refund')
         + (select count(*) from "GalaxusExternalBuy" e
             where e."galaxusOrderLineId" = l.id and e."cancelledAt" is null) linked
  from "GalaxusOrderLine" l
  join "GalaxusOrder" o on o.id = l."orderId"
  where o."cancelledAt" is null and o."archivedAt" is null
    and l."providerKey" ilike 'STX_%'
    and l."warehouseMarkedShippedAt" is null
    and l.quantity > 0
)
select ln.lid, ln.gx, ln.dt, ln.d::text d, ln.ln_ line_no, ln.pn, ln.gtin, ln.q, ln.shipped, ln.linked,
       greatest(ln.q - ln.shipped - ln.linked, 0) missing,
       ln.up::float up, sv."standardBuyPrice"::float std, sv."expressBuyPrice"::float expr, sv.stock sv_stock
from ln
left join "SupplierVariant" sv on sv."providerKey" = ln.pk
where ln.q > ln.shipped and ln.q > ln.linked
order by ln.d, ln.gx, ln.ln_;
