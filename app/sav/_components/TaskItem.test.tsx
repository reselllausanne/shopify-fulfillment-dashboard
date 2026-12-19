import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SavTaskRow } from "@/lib/sav/tasks";
import { TaskItem } from "./TaskItem";

const item: SavTaskRow = {
  id: "t1",
  kind: "RETURN_DECISION",
  orderName: "#8101",
  channel: "SHOPIFY",
  orderRef: null,
  unitId: null,
  lineId: null,
  title: "Retour reçu : Nike Dunk 42",
  details: null,
  status: "OPEN",
  decision: null,
  decidedBy: null,
  decidedAt: null,
  createdBy: "logistics",
  createdAt: "2026-12-10T09:00:00.000Z",
};
const noop = () => {};

describe("a return task's way to the order sheet", () => {
  it("opens the sheet on the file's refund window, and shows the rule's amounts, while the task is open", () => {
    const open: SavTaskRow = { ...item, marketplaceReturnId: "mr-1", details: { seenBy: "WAREHOUSE", refundQuote: { currency: "CHF", gross: 150, card: 142.5, storeCredit: 157.5, fullRefund: false } } };
    const html = renderToStaticMarkup(<TaskItem item={open} onChanged={noop} onError={noop} />);
    expect(html).toContain('href="/sav/commande?q=%238101&amp;retour=mr-1"');
    expect(html).toContain("Rembourser depuis la fiche");
    expect(html).toContain("Règle : 142.50 CHF sur la carte, ou 157.50 CHF en avoir.");
    expect(html).not.toContain("Suivi des retours");
  });
  it("a decided task links to the plain sheet; an undelivered parcel names the card only", () => {
    const done: SavTaskRow = { ...item, marketplaceReturnId: "mr-1", status: "DONE", decision: "Remboursé.", decidedBy: "sav", decidedAt: "2026-12-11T09:00:00.000Z", details: { refundQuote: { currency: "CHF", gross: 150, card: 150, storeCredit: null, fullRefund: true } } };
    const html = renderToStaticMarkup(<TaskItem item={done} onChanged={noop} onError={noop} />);
    expect(html).toContain('href="/sav/commande?q=%238101"');
    expect(html).not.toContain("Règle :");
    const back: SavTaskRow = { ...item, kind: "PARCEL_RETURNED", marketplaceReturnId: "mr-2", details: { refundQuote: { currency: "CHF", gross: 150, card: 150, storeCredit: null, fullRefund: true } } };
    expect(renderToStaticMarkup(<TaskItem item={back} onChanged={noop} onError={noop} />)).toContain("Règle : 150.00 CHF sur la carte (intégral, sans frais).");
  });
  it("a Galaxus return task never points at the Shopify sheet's refund window", () => {
    const galaxus: SavTaskRow = { ...item, channel: "GALAXUS_WAREHOUSE", orderName: "214108517", marketplaceReturnId: "mr-3" };
    expect(renderToStaticMarkup(<TaskItem item={galaxus} onChanged={noop} onError={noop} />)).not.toContain("retour=");
  });
});

describe("a task's link to the customer's Gorgias ticket", () => {
  it("opens the ticket in the app, in the same tab", () => {
    const html = renderToStaticMarkup(<TaskItem item={item} gorgiasUrl="/sav/gorgias?ticket=4242" onChanged={noop} onError={noop} />);
    expect(html).toContain('href="/sav/gorgias?ticket=4242"');
    expect(html).toContain("Ticket Gorgias");
    expect(html).not.toContain('target="_blank"');
    expect(html).not.toContain("gorgias.com");
  });

  it("shows no link without a ticket", () => {
    expect(renderToStaticMarkup(<TaskItem item={item} onChanged={noop} onError={noop} />)).not.toContain("Gorgias");
  });
});
