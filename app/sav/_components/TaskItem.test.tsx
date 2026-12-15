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
