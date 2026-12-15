import type { ReactNode } from "react";

/**
 * Page frame for the warehouse-built screens shown in the Admin view (supplier orders, purchases, price
 * survey): same background and width as inside the warehouse module, without its module switch.
 */
export function AdminFrame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[#F5F6F7] dark:bg-slate-950">
      <div className="mx-auto max-w-[1600px] px-4 py-5 pb-16">{children}</div>
    </div>
  );
}
