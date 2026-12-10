import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GorgiasTicket } from "@/lib/sav/gorgias";
import { GorgiasDeskColumns, GorgiasNotConfigured, GorgiasTicketRow } from "./GorgiasParts";

describe("the « Gorgias pas branché » panel", () => {
  it("lists exactly the variables to add on the server, and where the key is in Gorgias", () => {
    const html = renderToStaticMarkup(<GorgiasNotConfigured missing={["GORGIAS_USER_EMAIL", "GORGIAS_API_KEY"]} invalid={[]} />);
    expect(html).toContain("Gorgias pas branché");
    expect(html).toContain("GORGIAS_USER_EMAIL");
    expect(html).toContain("GORGIAS_API_KEY");
    expect(html).not.toContain("GORGIAS_DOMAIN");
    expect(html).toContain("/opt/resell/.env");
    expect(html).toContain("Settings → REST API");
    expect(html).toContain("Create API key");
    expect(html).toContain("SAV_ACTIONS_ENABLED=1");
  });

  it("names a variable that is set but unreadable, under its main name", () => {
    const html = renderToStaticMarkup(<GorgiasNotConfigured missing={[]} invalid={[{ name: "GORGIAS_EMAIL", reason: "ce n'est pas une adresse e-mail" }]} />);
    expect(html).toContain("GORGIAS_USER_EMAIL");
    expect(html).toContain("pas une adresse e-mail");
    expect(html).not.toContain("GORGIAS_API_KEY");
  });
});

describe("a ticket in a list", () => {
  const t: GorgiasTicket = {
    id: 4242,
    subject: "Où est ma commande ?",
    status: "open",
    channel: "email",
    customerEmail: "client@example.com",
    customerName: "Ana Bo",
    createdAt: "2026-12-09T10:00:00+00:00",
    updatedAt: "2026-12-10T08:30:00+00:00",
    excerpt: "Bonjour, ma commande #8101",
    assignee: null,
    messagesCount: 1,
    url: "https://acme.gorgias.com/app/ticket/4242",
  };

  it("opens in the app, in Gorgias, and leads to the customer's orders", () => {
    const html = renderToStaticMarkup(<GorgiasTicketRow t={t} openHref="/sav/gorgias?ticket=4242" />);
    expect(html).toContain("Où est ma commande ?");
    expect(html).toContain("Ouvert");
    expect(html).toContain("e-mail");
    expect(html).toContain('href="/sav/gorgias?ticket=4242"');
    expect(html).toContain('href="https://acme.gorgias.com/app/ticket/4242"');
    expect(html).toContain('href="/sav/commande?q=client%40example.com"');
  });
});

describe("the list and the open ticket", () => {
  const list = <section>LISTE</section>;

  it("side by side from lg with the list on the left; on a phone the ticket just opened comes above the list", () => {
    const html = renderToStaticMarkup(<GorgiasDeskColumns list={list} ticket={<section>TICKET</section>} ticketFirst />);
    expect(html).toContain("lg:grid-cols-");
    expect(html.indexOf("LISTE")).toBeLessThan(html.indexOf("TICKET"));
    // Brought into view below the sticky menu bar, not under it.
    expect(html).toMatch(/<div class="scroll-mt-16 self-start order-first lg:order-none"><section>TICKET/);
  });

  it("leaves it below the list after a search, and the hint when nothing is open", () => {
    const html = renderToStaticMarkup(<GorgiasDeskColumns list={list} ticket={<p>Choisir un ticket</p>} ticketFirst={false} />);
    expect(html).toContain('<div class="scroll-mt-16 self-start"><p>Choisir un ticket');
    expect(html).not.toContain("order-first");
  });
});
