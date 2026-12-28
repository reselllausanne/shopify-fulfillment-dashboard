"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type Column,
  type ColumnDef,
  type ColumnFiltersState,
  type FilterFn,
  type Row,
  type RowSelectionState,
  type SortingState,
  type Table as TanTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown, ListFilter, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Checkbox, Popover, PopoverContent, PopoverTrigger, Separator } from "@/components/ui/misc";

export type DataTableDensity = "compact" | "comfortable";

/** Column filter: value is a list of accepted values; empty list = no filter. */
export const inList: FilterFn<unknown> = (row, id, value: string[]) =>
  !value?.length || value.includes(String(row.getValue(id)));

export function selectionColumn<T>(): ColumnDef<T> {
  return {
    id: "_select",
    size: 36,
    enableSorting: false,
    header: ({ table }) => (
      <Checkbox
        aria-label="Tout sélectionner"
        checked={table.getIsAllPageRowsSelected() ? true : table.getIsSomePageRowsSelected() ? "indeterminate" : false}
        onCheckedChange={(v) => table.toggleAllPageRowsSelected(!!v)}
      />
    ),
    cell: ({ row }) => (
      <Checkbox
        aria-label="Sélectionner"
        checked={row.getIsSelected()}
        onCheckedChange={(v) => row.toggleSelected(!!v)}
        onClick={(e) => e.stopPropagation()}
      />
    ),
  };
}

export function SortHeader<T>({ column, children, align }: { column: Column<T>; children: React.ReactNode; align?: "right" }) {
  const dir = column.getIsSorted();
  return (
    <button
      type="button"
      onClick={column.getToggleSortingHandler()}
      className={cn(
        "-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground",
        align === "right" && "flex-row-reverse",
      )}
    >
      {children}
      {dir === "asc" ? (
        <ArrowUp className="size-3" />
      ) : dir === "desc" ? (
        <ArrowDown className="size-3" />
      ) : (
        <ChevronsUpDown className="size-3 opacity-40" />
      )}
    </button>
  );
}

export function FacetFilter<T>({
  table,
  columnId,
  title,
  options,
}: {
  table: TanTable<T>;
  columnId: string;
  title: string;
  options: { value: string; label: string; icon?: React.ReactNode }[];
}) {
  const column = table.getColumn(columnId);
  const selected = new Set((column?.getFilterValue() as string[] | undefined) ?? []);
  const facets = column?.getFacetedUniqueValues();
  const toggle = (v: string) => {
    const next = new Set(selected);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    column?.setFilterValue(next.size ? Array.from(next) : undefined);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className={cn("border-dashed", selected.size && "border-solid")}>
          <ListFilter />
          {title}
          {selected.size > 0 && (
            <>
              <Separator vertical className="mx-0.5 h-3.5" />
              <span className="rounded bg-primary/10 px-1 text-[11px] font-semibold text-primary">
                {selected.size === 1 ? options.find((o) => selected.has(o.value))?.label : `${selected.size}`}
              </span>
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-60 p-1">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            onClick={() => toggle(o.value)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
          >
            <Checkbox checked={selected.has(o.value)} tabIndex={-1} className="pointer-events-none" />
            {o.icon}
            <span className="flex-1 truncate text-left">{o.label}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{facets?.get(o.value) ?? 0}</span>
          </button>
        ))}
        {selected.size > 0 && (
          <>
            <div className="my-1 h-px bg-border" />
            <button
              type="button"
              onClick={() => column?.setFilterValue(undefined)}
              className="w-full rounded-md px-2 py-1.5 text-center text-sm hover:bg-accent"
            >
              Effacer
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ResetFilters<T>({ table }: { table: TanTable<T> }) {
  if (!table.getState().columnFilters.length) return null;
  return (
    <Button variant="ghost" size="sm" onClick={() => table.resetColumnFilters()}>
      Réinitialiser
      <X />
    </Button>
  );
}

type DataTableProps<T> = {
  data: T[];
  columns: ColumnDef<T, any>[];
  getRowId: (row: T) => string;
  onRowOpen?: (row: T) => void;
  activeRowId?: string | null;
  density?: DataTableDensity;
  globalFilter?: string;
  initialSorting?: SortingState;
  toolbar?: (table: TanTable<T>) => React.ReactNode;
  bulkActions?: (rows: Row<T>[], clear: () => void) => React.ReactNode;
  empty?: React.ReactNode;
  pageSize?: number;
  rowClassName?: (row: T) => string | undefined;
  keyboard?: boolean;
  hiddenColumns?: string[];
};

export function DataTable<T>({
  data,
  columns,
  getRowId,
  onRowOpen,
  activeRowId,
  density = "comfortable",
  globalFilter,
  initialSorting = [],
  toolbar,
  bulkActions,
  empty,
  pageSize = 50,
  rowClassName,
  keyboard = true,
  hiddenColumns = [],
}: DataTableProps<T>) {
  const [sorting, setSorting] = React.useState<SortingState>(initialSorting);
  const [columnFilters, setColumnFilters] = React.useState<ColumnFiltersState>([]);
  const [rowSelection, setRowSelection] = React.useState<RowSelectionState>({});
  const [cursor, setCursor] = React.useState<number>(-1);
  const bodyRef = React.useRef<HTMLTableSectionElement>(null);

  const table = useReactTable({
    data,
    columns,
    getRowId,
    state: { sorting, columnFilters, rowSelection, globalFilter },
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    getPaginationRowModel: getPaginationRowModel(),
    globalFilterFn: "includesString",
    initialState: {
      pagination: { pageSize },
      columnVisibility: Object.fromEntries(hiddenColumns.map((id) => [id, false])),
    },
  });

  const rows = table.getRowModel().rows;
  const selected = table.getSelectedRowModel().rows;

  React.useEffect(() => {
    if (!keyboard) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
      if (document.querySelector("[role=dialog]")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setCursor((c) => Math.min(rows.length - 1, c + 1));
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setCursor((c) => Math.max(0, c - 1));
      } else if (e.key === "Enter" && cursor >= 0 && rows[cursor]) {
        e.preventDefault();
        onRowOpen?.(rows[cursor].original);
      } else if (e.key === "x" && cursor >= 0 && rows[cursor]) {
        e.preventDefault();
        rows[cursor].toggleSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keyboard, rows, cursor, onRowOpen]);

  React.useEffect(() => {
    if (cursor < 0) return;
    bodyRef.current?.querySelectorAll("tr")[cursor]?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const cellPad = density === "compact" ? "h-9" : "h-12";

  return (
    <div className="flex min-h-0 flex-col">
      {toolbar ? <div className="flex flex-wrap items-center gap-2 pb-3">{toolbar(table)}</div> : null}

      <div className="relative overflow-hidden rounded-lg border bg-card shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full caption-bottom border-collapse text-sm">
            <thead className="sticky top-0 z-10 bg-muted/60 backdrop-blur">
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id} className="border-b">
                  {hg.headers.map((h) => (
                    <th
                      key={h.id}
                      style={{ width: h.column.columnDef.size !== 150 ? h.column.columnDef.size : undefined }}
                      className="h-9 whitespace-nowrap px-3 text-left align-middle text-xs font-medium text-muted-foreground first:pl-4 last:pr-4"
                    >
                      {h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody ref={bodyRef}>
              {rows.length ? (
                rows.map((row, i) => {
                  const isActive = activeRowId === row.id;
                  return (
                    <tr
                      key={row.id}
                      data-state={row.getIsSelected() ? "selected" : undefined}
                      onClick={() => {
                        setCursor(i);
                        onRowOpen?.(row.original);
                      }}
                      className={cn(
                        "group border-b transition-colors last:border-0",
                        onRowOpen && "cursor-pointer",
                        "hover:bg-accent/50 data-[state=selected]:bg-primary/[0.04]",
                        cursor === i && "bg-accent/60 shadow-[inset_2px_0_0_hsl(var(--primary))]",
                        isActive && "bg-primary/[0.06] shadow-[inset_2px_0_0_hsl(var(--primary))]",
                        rowClassName?.(row.original),
                      )}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <td key={cell.id} className={cn(cellPad, "px-3 align-middle first:pl-4 last:pr-4")}>
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      ))}
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={columns.length} className="p-0">
                    {empty ?? <div className="py-16 text-center text-sm text-muted-foreground">Aucun résultat.</div>}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between gap-2 border-t bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {table.getFilteredRowModel().rows.length} ligne{table.getFilteredRowModel().rows.length > 1 ? "s" : ""}
            {keyboard ? <span className="ml-3 hidden sm:inline">J / K pour naviguer · ↵ ouvrir{bulkActions ? " · X sélectionner" : ""}</span> : null}
          </span>
          {table.getPageCount() > 1 && (
            <div className="flex items-center gap-1">
              <span className="mr-2 tabular-nums">
                Page {table.getState().pagination.pageIndex + 1} / {table.getPageCount()}
              </span>
              <Button variant="secondary" size="icon-sm" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
                <ChevronLeft />
              </Button>
              <Button variant="secondary" size="icon-sm" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
                <ChevronRight />
              </Button>
            </div>
          )}
        </div>
      </div>

      {bulkActions && selected.length > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
          <div className="pointer-events-auto flex items-center gap-2 rounded-xl border bg-popover px-3 py-2 shadow-2xl animate-in fade-in-0 slide-in-from-bottom-4">
            <span className="pr-1 text-sm font-medium tabular-nums">
              {selected.length} sélectionnée{selected.length > 1 ? "s" : ""}
            </span>
            <Separator vertical />
            {bulkActions(selected, () => table.resetRowSelection())}
            <Separator vertical />
            <Button variant="ghost" size="icon-sm" onClick={() => table.resetRowSelection()} aria-label="Désélectionner">
              <X />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
