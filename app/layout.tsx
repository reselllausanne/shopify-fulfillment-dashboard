import type { Metadata } from "next";
import "./globals.css";
import AppNav from "@/app/components/AppNav";
import { ThemeProvider } from "@/app/components/ThemeProvider";

export const metadata: Metadata = {
  title: "Supplier Order Management",
  description: "Order matching and inventory management system",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var q=new URLSearchParams(location.search);var p=location.pathname||"";var isReturns=p==="/returns"||p.indexOf("/returns/")===0;if(q.get("embed")==="1")document.documentElement.dataset.embed="1";if(p==="/ops"||p.indexOf("/ops/")===0)document.documentElement.dataset.ops="1";if(isReturns){document.documentElement.classList.remove("dark");return;}var t=localStorage.getItem("theme");var d=t==="dark"||(!t&&window.matchMedia("(prefers-color-scheme: dark)").matches);if(d)document.documentElement.classList.add("dark");}catch(e){}})();`,
          }}
        />
      </head>
      <body className="min-h-screen bg-gray-50 text-gray-900 antialiased dark:bg-slate-950 dark:text-slate-100">
        <ThemeProvider>
          <AppNav />
          {children}
        </ThemeProvider>
      </body>
    </html>
  );
}

