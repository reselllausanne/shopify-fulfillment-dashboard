/** Mock-data pages of the console (inbox, orders, cancels…) are only shown with NEXT_PUBLIC_OPS_PROTOTYPE=1. */
export const OPS_PROTOTYPE = process.env.NEXT_PUBLIC_OPS_PROTOTYPE === "1";
