import { notifyNtfy } from "@/lib/notify/ntfy";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { createSavActions, isSavActionsEnabled } from "./actions";
import { loadOrderFiles } from "./orderFile";

/** The SAV actions wired to the real shop, the live order file and the owner's notifications. */
export const savActions = createSavActions({
  gql: (query, variables, options) => shopifyGraphQL(query, variables, options),
  loadFile: async (orderName) => (await loadOrderFiles(orderName)).find((f) => f.order.name === orderName) ?? null,
  notify: (m) => notifyNtfy({ title: m.title, message: m.message, tags: ["moneybag"] }),
  enabled: () => isSavActionsEnabled(),
  now: () => new Date(),
});
