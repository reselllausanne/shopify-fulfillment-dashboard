import { mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { allShopifyNotifications } from "@/shopify/notifications/source";

/**
 * The files of shopify/notifications/dist: what gets pasted into Shopify. Each starts with a Liquid
 * comment that names the notification and gives its subject line (Shopify keeps the subject in a field
 * of its own). Built with the default shop settings, never with the environment of whoever runs it.
 */
export function shopifyDistFiles(brand: MailBrand = mailBrand({})): Array<{ name: string; content: string }> {
  return allShopifyNotifications(brand).map((n) => ({
    name: `${n.id}.${n.lang}.liquid`,
    content: `{% comment %}
  Notification Shopify : ${n.adminName} (${n.lang})
  Objet à coller dans le champ « Objet » :
  ${n.subject}
  Fichier généré par npm run mails:shopify, ne pas modifier à la main.
{% endcomment %}
${n.body}`,
  }));
}
