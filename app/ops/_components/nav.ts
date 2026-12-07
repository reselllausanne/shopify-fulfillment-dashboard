import {
  Ban,
  BookOpen,
  PackagePlus,
  HeartPulse,
  Inbox,
  MessagesSquare,
  Package,
  ReceiptText,
  Settings2,
  ShoppingBag,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import type { Role } from "../_lib/types";

export type NavItem = {
  key: string;
  label: string;
  href: string;
  icon: LucideIcon;
  roles: Role[];
  external?: boolean;
  shortcut?: string;
};

export const PRIMARY_NAV: NavItem[] = [
  { key: "inbox", label: "À traiter", href: "/ops/a-traiter", icon: Inbox, roles: ["owner", "sav", "logistics"], shortcut: "G T" },
  { key: "orders", label: "Commandes", href: "/ops/commandes", icon: ReceiptText, roles: ["owner", "sav"], shortcut: "G C" },
  { key: "incoming", label: "Arrivages", href: "/ops/arrivages", icon: PackagePlus, roles: ["owner", "sav", "logistics"], shortcut: "G A" },
  { key: "cancels", label: "Annulations", href: "/ops/annulations", icon: Ban, roles: ["owner", "sav"] },
  { key: "returns", label: "Retours", href: "/ops/retours", icon: Undo2, roles: ["owner", "sav", "logistics"], shortcut: "G R" },
  { key: "logistics", label: "Logistique", href: "/ops/logistique", icon: Package, roles: ["owner", "logistics"], shortcut: "G L" },
  { key: "sav", label: "Assistant SAV", href: "/sav", icon: MessagesSquare, roles: ["owner", "sav"], external: true },
  { key: "buying", label: "Achats", href: "/ops/achats", icon: ShoppingBag, roles: ["owner"] },
  { key: "health", label: "Santé", href: "/ops/sante", icon: HeartPulse, roles: ["owner"] },
];

export const SECONDARY_NAV: NavItem[] = [
  { key: "rules", label: "Règles", href: "/ops/regles", icon: BookOpen, roles: ["owner", "sav", "logistics"] },
  { key: "admin", label: "Admin", href: "/ops/admin", icon: Settings2, roles: ["owner"] },
];

export function navForRole(items: NavItem[], role: Role) {
  return items.filter((i) => i.roles.includes(role));
}
