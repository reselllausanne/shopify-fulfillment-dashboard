/**
 * Creates (or updates) the Resell card in Gorgias: one HTTP integration that reads /api/gorgias/widget for the
 * ticket's customer, and the sidebar widget that shows it with its three buttons. Safe to run again.
 *
 *   GORGIAS_DOMAIN=… GORGIAS_USER_EMAIL=… GORGIAS_API_KEY=… GORGIAS_WIDGET_TOKEN=… \
 *   APP_URL=https://solution.resell-lausanne.ch node scripts/sav/setup-gorgias-widget.mjs [--apply]
 *
 * Without --apply it only says what exists and what it would do. No value of a key or token is ever printed.
 */
const NAME = "Resell Ops";
const need = (k) => {
  const v = String(process.env[k] ?? "").trim().replace(/^["']|["']$/g, "");
  if (!v) throw new Error(`Variable manquante : ${k}`);
  return v;
};
const domain = need("GORGIAS_DOMAIN").replace(/^https?:\/\//, "").replace(/\.gorgias\.com.*$/, "");
const auth = `Basic ${Buffer.from(`${need("GORGIAS_USER_EMAIL")}:${need("GORGIAS_API_KEY")}`).toString("base64")}`;
const token = need("GORGIAS_WIDGET_TOKEN");
const app = need("APP_URL").replace(/\/$/, "");
const apply = process.argv.includes("--apply");

async function api(method, path, body) {
  const res = await fetch(`https://${domain}.gorgias.com${path}`, {
    method,
    headers: { authorization: auth, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Gorgias ${method} ${path} : ${res.status} ${text.replaceAll(token, "<jeton>").slice(0, 600)}`);
  return text ? JSON.parse(text) : null;
}

const field = (key, label, value, editable = false, mandatory = false) => ({ key, label, value, editable, mandatory });
const button = (label, fields) => ({
  label,
  action: {
    method: "POST",
    url: `${app}/api/gorgias/widget/action`,
    params: [],
    headers: [field("Authorization", "Authorization", `Bearer ${token}`)],
    body: { contentType: "application/x-www-form-urlencoded", "application/json": {}, "application/x-www-form-urlencoded": fields },
  },
});
const text = (path, title, order) => ({ type: "text", path, title, order });

const integration = {
  name: NAME,
  type: "http",
  description: "Commandes, paires, retards et retours du client, lus dans Resell Ops.",
  http: {
    url: `${app}/api/gorgias/widget?email={{ticket.customer.email}}&ticket={{ticket.id}}`,
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    request_content_type: "application/json",
    response_content_type: "application/json",
    triggers: { "ticket-created": true, "ticket-message-created": true },
  },
};

const template = {
  type: "wrapper",
  widgets: [
    {
      type: "card",
      path: "",
      title: NAME,
      order: 0,
      meta: {
        displayCard: true,
        link: "{{liens.fiche_client}}",
        custom: {
          links: [
            { label: "Toutes les commandes", url: "{{liens.fiche_client}}" },
            { label: "Ouvrir un retour", url: "{{liens.nouveau_retour}}" },
          ],
          buttons: [
            button("Demander à Théo", [
              field("action", "Action", "ask_theo"),
              field("order", "Commande", "{{derniere_commande}}", true, true),
              field("text", "Ta question", "", true, true),
              field("agent", "Agent", "{{current_user.firstname}}"),
              field("ticket", "Ticket", "{{ticket.id}}"),
            ]),
            button("Proposer une amélioration", [
              field("action", "Action", "suggest"),
              field("text", "Ton idée (outil, règle, modèle)", "", true, true),
              field("agent", "Agent", "{{current_user.firstname}}"),
              field("ticket", "Ticket", "{{ticket.id}}"),
            ]),
            button("Client prévenu du retard", [
              field("action", "Action", "late_informed"),
              field("order", "Commande", "{{commande_en_retard}}", true, true),
              field("agent", "Agent", "{{current_user.firstname}}"),
              field("ticket", "Ticket", "{{ticket.id}}"),
            ]),
          ],
        },
      },
      widgets: [
        text("resume", "Résumé", 0),
        text("alerte", "Alerte", 1),
        {
          type: "list",
          path: "commandes",
          order: 2,
          meta: { limit: 5 },
          widgets: [
            {
              type: "card",
              path: "",
              title: "{{numero}} · {{canal}}",
              order: 0,
              meta: { displayCard: true, link: "{{fiche_lien}}" },
              widgets: [
                text("date", "Date", 0),
                text("montant", "Montant", 1),
                text("etat", "État", 2),
                text("a_faire", "Tu peux", 3),
                text("modele", "Modèle conseillé", 4),
                text("articles", "Articles", 5),
                text("retard", "Retard", 6),
                text("colis", "Colis", 7),
                text("retour", "Retour", 8),
                text("question_theo", "Question à Théo", 9),
              ],
            },
          ],
        },
      ],
    },
  ],
};

const all = (await api("GET", "/api/integrations?type=http&limit=100")).data ?? [];
let mine = all.find((i) => i.name === NAME);
console.log(`Intégrations HTTP : ${all.length} (${all.map((i) => i.name).join(", ") || "aucune"}).`);
if (!apply) {
  console.log(mine ? `« ${NAME} » existe (id ${mine.id}) : serait mise à jour.` : `« ${NAME} » serait créée.`);
  process.exit(0);
}
mine = mine ? await api("PUT", `/api/integrations/${mine.id}`, integration) : await api("POST", "/api/integrations", integration);
console.log(`Intégration « ${NAME} » prête (id ${mine.id}).`);
// Gorgias may ignore the filter: keep only our own card, never overwrite someone else's.
const widgets = await api("GET", `/api/widgets?integration_id=${mine.id}&limit=100`);
const list = (Array.isArray(widgets) ? widgets : (widgets?.data ?? [])).filter((w) => w.integration_id === mine.id);
const body = { type: "http", context: "ticket", integration_id: mine.id, order: 0, template };
const widget = list[0] ? await api("PUT", `/api/widgets/${list[0].id}`, body) : await api("POST", "/api/widgets", body);
console.log(`Carte ${list[0] ? "mise à jour" : "créée"} (id ${widget.id}).`);
