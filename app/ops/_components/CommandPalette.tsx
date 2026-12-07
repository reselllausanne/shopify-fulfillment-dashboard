"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Moon, Plus, ReceiptText, Undo2 } from "lucide-react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Kbd } from "@/components/ui/misc";
import { useTheme } from "@/app/components/ThemeProvider";
import { ORDERS } from "../_lib/mock";
import { CHANNEL, TASK_TYPE } from "../_lib/vocabulary";
import { PRIMARY_NAV, SECONDARY_NAV, navForRole } from "./nav";
import { tasksForRole, useOps } from "./store";

export function CommandPalette() {
  const router = useRouter();
  const { paletteOpen, setPaletteOpen, role, tasks, returns } = useOps();
  const { toggleTheme } = useTheme();
  const [search, setSearch] = React.useState("");
  const limit = search.trim() ? undefined : 4;

  const go = (href: string, external?: boolean) => {
    setPaletteOpen(false);
    setSearch("");
    if (external) window.open(href, "_blank");
    else router.push(href);
  };

  return (
    <DialogPrimitive.Root open={paletteOpen} onOpenChange={setPaletteOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-[14vh] z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-xl border bg-popover shadow-2xl data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95">
          <DialogPrimitive.Title className="sr-only">Recherche</DialogPrimitive.Title>
          <Command loop>
            <CommandInput
              placeholder="Commande, client, email, n° de suivi, SKU, EAN…"
              autoFocus
              value={search}
              onValueChange={setSearch}
            />
            <CommandList>
              <CommandEmpty>Aucun résultat.</CommandEmpty>
              <CommandGroup heading={limit ? "Commandes récentes" : "Commandes"}>
                {ORDERS.slice(0, limit).map((o) => (
                  <CommandItem
                    key={o.id}
                    value={[
                      o.ref,
                      o.customer.name,
                      o.customer.email,
                      ...o.lines.flatMap((l) => [l.product.name, l.product.sku, l.product.ean, l.buy?.tracking ?? ""]),
                    ].join(" ")}
                    onSelect={() => go(`/ops/commandes/${o.id}`)}
                  >
                    <ReceiptText />
                    <span className="font-medium tabular-nums">{o.ref}</span>
                    <span className="truncate text-muted-foreground">
                      {o.customer.name} · {o.lines[0]?.product.name}
                    </span>
                    <span className="ml-auto text-xs text-muted-foreground">{CHANNEL[o.channel].short}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandGroup heading="Tâches">
                {tasksForRole(tasks, role).slice(0, limit).map((t) => (
                  <CommandItem
                    key={t.id}
                    value={`${t.id} ${t.orderRef} ${t.product.name} ${TASK_TYPE[t.type].label} ${t.cause}`}
                    onSelect={() => go(`/ops/a-traiter?t=${t.id}`)}
                  >
                    {(() => {
                      const Icon = TASK_TYPE[t.type].icon;
                      return <Icon />;
                    })()}
                    <span className="font-medium">{TASK_TYPE[t.type].label}</span>
                    <span className="truncate text-muted-foreground">
                      {t.orderRef} · {t.product.name}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandGroup heading="Retours">
                {returns.slice(0, limit).map((r) => (
                  <CommandItem
                    key={r.id}
                    value={`${r.ref} ${r.orderRef} ${r.customer} ${r.product.name} ${r.tracking ?? ""}`}
                    onSelect={() => go(`/ops/commandes/${r.orderId}`)}
                  >
                    <Undo2 />
                    <span className="font-medium">{r.ref}</span>
                    <span className="truncate text-muted-foreground">
                      {r.customer} · {r.product.name}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Aller à">
                {[...navForRole(PRIMARY_NAV, role), ...navForRole(SECONDARY_NAV, role)].map((item) => {
                  const Icon = item.icon;
                  return (
                    <CommandItem key={item.key} value={`aller ${item.label}`} onSelect={() => go(item.href, item.external)}>
                      <Icon />
                      {item.label}
                      {item.shortcut ? (
                        <span className="ml-auto flex gap-1">
                          {item.shortcut.split(" ").map((k) => (
                            <Kbd key={k}>{k}</Kbd>
                          ))}
                        </span>
                      ) : null}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
              <CommandGroup heading="Actions">
                <CommandItem value="action créer un retour" onSelect={() => go("/ops/retours/nouveau")}>
                  <Plus />
                  Créer un retour
                </CommandItem>
                <CommandItem
                  value="action changer de thème sombre clair"
                  onSelect={() => {
                    toggleTheme();
                    setPaletteOpen(false);
                  }}
                >
                  <Moon />
                  Changer de thème
                </CommandItem>
              </CommandGroup>
            </CommandList>
            <div className="flex items-center gap-3 border-t px-3 py-2 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> naviguer
              </span>
              <span className="flex items-center gap-1">
                <Kbd>↵</Kbd> ouvrir
              </span>
              <span className="flex items-center gap-1">
                <Kbd>Esc</Kbd> fermer
              </span>
            </div>
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
