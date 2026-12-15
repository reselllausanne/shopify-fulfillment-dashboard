/** Until when the auto StockX buyer leaves a pair for us to buy at Aubonne. */
export function BuyerWaitNote({ until, shopify, pending = false }: { until: string | null; shopify: boolean; pending?: boolean }) {
  if (!until) {
    return <div className="mt-1 text-xs text-muted-foreground">L&apos;acheteur StockX n&apos;attend pas : il peut l&apos;acheter à tout moment.</div>;
  }
  const date = new Date(until).toLocaleString("fr-CH", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Zurich",
  });
  if (pending) {
    return (
      <div className="mt-1 text-xs font-medium text-amber-600">
        Vérifier en rayon à Aubonne : l&apos;acheteur StockX attend ta réponse, au plus tard le {date}.
      </div>
    );
  }
  return (
    <div className="mt-1 text-xs font-medium text-amber-600">
      À acheter à Aubonne avant {date} : ensuite l&apos;acheteur StockX la prend{shopify ? " (express : tout de suite)" : ""}.
    </div>
  );
}
