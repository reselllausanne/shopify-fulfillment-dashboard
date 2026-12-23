import { notifyNtfy } from "@/lib/notify/ntfy";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { completeUndeliverableReturnFile, refundShopifyReturn, refuseShopifyReturn } from "@/shopify/returns/opsReturnFlow";
import { createSavActions, isSavActionsEnabled } from "./actions";
import { loadOrderFiles } from "./orderFile";
import { buildReturnRefundedMail, returnMailReady, sendReturnMail } from "./returnMail";

/**
 * The SAV actions wired to the real shop, the live order file and the owner's notifications. A return is refunded
 * by the return flow of the ops console (processed and closed in Shopify), only ever called behind the
 * SAV_ACTIONS_ENABLED check of `execute`. The store credit bonus of a return goes through `gql`
 * (storeCreditAccountCredit), behind the same check (`execute`, `retryReturnBonus`).
 */
export const savActions = createSavActions({
  gql: (query, variables, options) => shopifyGraphQL(query, variables, options),
  loadFile: async (orderName) => (await loadOrderFiles(orderName)).find((f) => f.order.name === orderName) ?? null,
  notify: (m) => notifyNtfy({ title: m.title, message: m.message, tags: ["moneybag"] }),
  enabled: () => isSavActionsEnabled(),
  now: () => new Date(),
  refundReturn: (input) => refundShopifyReturn(input),
  refuseReturn: (input) => refuseShopifyReturn(input),
  completeReturnFile: (input) => completeUndeliverableReturnFile(input),
  returnMail: { ready: () => returnMailReady(), send: (to, facts, language) => sendReturnMail(to, buildReturnRefundedMail(facts, language)) },
});
