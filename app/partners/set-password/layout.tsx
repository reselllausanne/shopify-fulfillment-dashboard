import type { Metadata } from "next";
import type { ReactNode } from "react";

// The address carries a one-time token: never pass it on in a Referer header, never index the page.
export const metadata: Metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

export default function SetPasswordLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
