import type { Metadata } from "next";
import { OpsShell } from "./_components/OpsShell";

export const metadata: Metadata = {
  title: { default: "Console ops", template: "%s · Console ops" },
};

export default function OpsLayout({ children }: { children: React.ReactNode }) {
  return <OpsShell>{children}</OpsShell>;
}
