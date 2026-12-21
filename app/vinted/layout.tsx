import type { Metadata, Viewport } from "next";

export const metadata: Metadata = { title: "Mes trouvailles Vinted", description: "Les bonnes affaires Vinted, dès qu'elles sortent." };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#fff7f1" };

export default function VintedLayout({ children }: { children: React.ReactNode }) {
  return children;
}
