/**
 * In-memory stand-in for the Prisma tables the StockX lifecycle code touches.
 * State persists across calls (the point: scenarios run the REAL functions one after the other).
 *
 * Where-clauses are evaluated with SQL three-valued logic (TRUE / FALSE / UNKNOWN), because the
 * NULL-status bug class (a bare `NOT IN` silently dropping NULL rows) only shows up that way.
 * Unique constraints throw P2002 like Postgres. `@updatedAt` is bumped on every write.
 *
 * Test support only: no DB, no network.
 */
import { Prisma } from "@prisma/client";

type Row = Record<string, any>;
type Tri = true | false | null;

const and3 = (vals: Tri[]): Tri => (vals.includes(false) ? false : vals.includes(null) ? null : true);
const or3 = (vals: Tri[]): Tri => (vals.includes(true) ? true : vals.includes(null) ? null : false);
const not3 = (v: Tri): Tri => (v === null ? null : !v);

const isNullish = (v: unknown) => v === null || v === undefined;
const isDate = (v: unknown): v is Date => v instanceof Date;

function same(a: any, b: any): boolean {
  if (isDate(a) || isDate(b)) return new Date(a as any).getTime() === new Date(b as any).getTime();
  return a === b;
}

function order(a: any, b: any): number {
  if (isDate(a) || isDate(b)) return new Date(a).getTime() - new Date(b).getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function fieldCond(rawValue: any, cond: any): Tri {
  const value = isNullish(rawValue) ? null : rawValue;
  if (cond === null) return value === null;
  if (isDate(cond) || typeof cond !== "object") return value === null ? null : same(value, cond);
  const insensitive = cond.mode === "insensitive";
  const text = (v: any) => (insensitive ? String(v).toLowerCase() : String(v));
  const parts: Tri[] = [];
  for (const [op, arg] of Object.entries(cond)) {
    if (op === "mode") continue;
    if (op === "equals") parts.push(arg === null ? value === null : value === null ? null : same(value, arg));
    else if (op === "not") {
      if (arg === null) parts.push(value !== null);
      else if (typeof arg === "object" && !isDate(arg)) parts.push(not3(fieldCond(value, arg)));
      else parts.push(value === null ? null : !same(value, arg));
    } else if (op === "in") parts.push(value === null ? null : (arg as any[]).some((x) => same(value, x)));
    else if (op === "notIn") parts.push(value === null ? null : !(arg as any[]).some((x) => same(value, x)));
    else if (op === "contains") parts.push(value === null ? null : text(value).includes(text(arg)));
    else if (op === "startsWith") parts.push(value === null ? null : text(value).startsWith(text(arg)));
    else if (op === "endsWith") parts.push(value === null ? null : text(value).endsWith(text(arg)));
    else if (op === "gte") parts.push(value === null ? null : order(value, arg) >= 0);
    else if (op === "gt") parts.push(value === null ? null : order(value, arg) > 0);
    else if (op === "lte") parts.push(value === null ? null : order(value, arg) <= 0);
    else if (op === "lt") parts.push(value === null ? null : order(value, arg) < 0);
    else throw new Error(`memoryPrisma: unsupported operator ${op}`);
  }
  return and3(parts);
}

type TableOpts = {
  unique?: string[][];
  /** @default(now()) columns other than createdAt / updatedAt. */
  nowColumns?: string[];
  updatedAt?: boolean;
  createdAt?: boolean;
  relations?: Record<string, (row: Row) => Row | null | undefined>;
  includes?: Record<string, (row: Row, arg: any) => any>;
};

let idSeq = 0;
let clock: () => Date = () => new Date();
export const setNow = (fn: (() => Date) | null) => {
  clock = fn ?? (() => new Date());
};

function clone<T>(v: T): T {
  return structuredClone(v);
}

function conflict(table: string): Error {
  return Object.assign(new Error(`Unique constraint failed on ${table}`), { code: "P2002" });
}

class Table {
  rows: Row[] = [];
  constructor(
    readonly name: string,
    readonly opts: TableOpts = {}
  ) {}

  private evalWhere(row: Row, where: any): Tri {
    if (!where) return true;
    const parts: Tri[] = [];
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === "AND") parts.push(and3((Array.isArray(cond) ? cond : [cond]).map((c) => this.evalWhere(row, c))));
      else if (key === "OR") parts.push(or3((cond as any[]).map((c) => this.evalWhere(row, c))));
      else if (key === "NOT") {
        const list = Array.isArray(cond) ? cond : [cond];
        parts.push(and3(list.map((c) => not3(this.evalWhere(row, c)))));
      } else if (this.opts.relations?.[key]) {
        const rel = this.opts.relations[key](row);
        parts.push(rel ? this.evalNested(rel, cond) : false);
      } else parts.push(fieldCond(row[key], cond));
    }
    return and3(parts);
  }

  private evalNested(row: Row, where: any): Tri {
    return new Table("nested").evalWhere(row, where);
  }

  private matches(row: Row, where: any): boolean {
    return this.evalWhere(row, where) === true;
  }

  private uniqueFilter(where: any): Row {
    const flat: Row = {};
    for (const [k, v] of Object.entries(where ?? {})) {
      if (v && typeof v === "object" && !isDate(v) && k.includes("_") && !k.startsWith("_") && !("in" in (v as any))) {
        Object.assign(flat, v);
      } else flat[k] = v;
    }
    return flat;
  }

  private shape(row: Row, args: any): Row {
    const out = clone(row);
    const includes = this.opts.includes ?? {};
    for (const [key, arg] of Object.entries<any>(args?.include ?? {})) {
      if (arg === false || arg == null) continue;
      if (includes[key]) out[key] = clone(includes[key](row, arg));
    }
    for (const [key, arg] of Object.entries<any>(args?.select ?? {})) {
      if (!arg || arg === true) continue;
      const rel = this.opts.relations?.[key];
      if (rel) out[key] = clone(rel(row) ?? null);
    }
    return out;
  }

  private checkUnique(candidate: Row, self?: Row) {
    for (const cols of this.opts.unique ?? []) {
      if (cols.some((c) => isNullish(candidate[c]))) continue;
      const clash = this.rows.find((r) => r !== self && cols.every((c) => same(r[c], candidate[c])));
      if (clash) throw conflict(`${this.name}(${cols.join(",")})`);
    }
  }

  private assign(row: Row, data: Row) {
    for (const [k, v] of Object.entries(data ?? {})) {
      if (v === undefined) continue;
      row[k] = v === Prisma.DbNull || v === Prisma.JsonNull ? null : clone(v);
    }
  }

  private insert(data: Row): Row {
    const row: Row = {};
    this.assign(row, data);
    if (!row.id) row.id = `${this.name}-${++idSeq}`;
    const now = clock();
    for (const c of this.opts.nowColumns ?? []) if (row[c] === undefined) row[c] = now;
    if (this.opts.createdAt !== false && !row.createdAt) row.createdAt = now;
    if (this.opts.updatedAt !== false && !row.updatedAt) row.updatedAt = now;
    this.checkUnique(row);
    this.rows.push(row);
    return row;
  }

  private find(where: any): Row | undefined {
    return this.rows.find((r) => this.matches(r, this.uniqueFilter(where)));
  }

  private sorted(rows: Row[], orderBy: any): Row[] {
    const specs = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o: any) => Object.entries(o));
    if (!specs.length) return rows;
    return [...rows].sort((a, b) => {
      for (const [field, dir] of specs as Array<[string, "asc" | "desc"]>) {
        const av = a[field];
        const bv = b[field];
        if (isNullish(av) && isNullish(bv)) continue;
        if (isNullish(av)) return 1;
        if (isNullish(bv)) return -1;
        const c = order(av, bv);
        if (c !== 0) return dir === "desc" ? -c : c;
      }
      return 0;
    });
  }

  // ---- Prisma-shaped API ----
  findMany = async (args: any = {}) => {
    let rows = this.rows.filter((r) => this.matches(r, args.where));
    rows = this.sorted(rows, args.orderBy);
    if (args.skip) rows = rows.slice(args.skip);
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows.map((r) => this.shape(r, args));
  };
  findFirst = async (args: any = {}) => (await this.findMany({ ...args, take: 1 }))[0] ?? null;
  findUnique = async (args: any) => {
    const r = this.find(args.where);
    return r ? this.shape(r, args) : null;
  };
  count = async (args: any = {}) => this.rows.filter((r) => this.matches(r, args.where)).length;
  create = async (args: any) => this.shape(this.insert(args.data), args);
  createMany = async (args: any) => {
    for (const data of args.data) this.insert(data);
    return { count: args.data.length };
  };
  update = async (args: any) => {
    const row = this.find(args.where);
    if (!row) throw Object.assign(new Error(`${this.name}: record not found`), { code: "P2025" });
    const next = { ...row };
    this.assign(next, args.data);
    if (this.opts.updatedAt !== false && args.data?.updatedAt === undefined) next.updatedAt = clock();
    this.checkUnique(next, row);
    Object.assign(row, next);
    return this.shape(row, args);
  };
  updateMany = async (args: any) => {
    const hit = this.rows.filter((r) => this.matches(r, args.where));
    for (const row of hit) {
      const next = { ...row };
      this.assign(next, args.data);
      if (this.opts.updatedAt !== false && args.data?.updatedAt === undefined) next.updatedAt = clock();
      this.checkUnique(next, row);
      Object.assign(row, next);
    }
    return { count: hit.length };
  };
  upsert = async (args: any) => {
    const row = this.find(args.where);
    if (row) return this.update({ where: args.where, data: args.update, select: args.select, include: args.include });
    return this.create({ data: args.create, select: args.select, include: args.include });
  };
  delete = async (args: any) => {
    const row = this.find(args.where);
    if (!row) throw Object.assign(new Error(`${this.name}: record not found`), { code: "P2025" });
    this.rows.splice(this.rows.indexOf(row), 1);
    return clone(row);
  };
  deleteMany = async (args: any = {}) => {
    const hit = this.rows.filter((r) => this.matches(r, args.where));
    this.rows = this.rows.filter((r) => !hit.includes(r));
    return { count: hit.length };
  };
}

export function createMemoryPrisma() {
  const t: Record<string, Table> = {};
  const lines = () => t.galaxusOrderLine.rows;
  const orders = () => t.galaxusOrder.rows;
  const defs: Array<[string, TableOpts]> = [
    ["orderMatch", { unique: [["shopifyLineItemId"], ["customerTrackingToken"]] }],
    [
      "galaxusStockxMatch",
      {
        unique: [["galaxusOrderLineId", "unitIndex"]],
        relations: {
          order: (r) => orders().find((o) => o.id === r.galaxusOrderId),
          orderLine: (r) => lines().find((l) => l.id === r.galaxusOrderLineId),
        },
        includes: {
          order: (r) => orders().find((o) => o.id === r.galaxusOrderId),
          orderLine: (r) => lines().find((l) => l.id === r.galaxusOrderLineId),
        },
      },
    ],
    ["decathlonStockxMatch", { unique: [["decathlonOrderLineId"]] }],
    ["stxPurchaseUnit", { unique: [["stockxOrderId"]] }],
    [
      "galaxusOrder",
      {
        unique: [["galaxusOrderId"]],
        includes: {
          lines: (r, arg) => {
            const where = typeof arg === "object" ? arg.where : undefined;
            return lines().filter((l) => l.orderId === r.id && (!where || where.id === undefined || l.id === where.id));
          },
          shipments: () => [],
        },
      },
    ],
    ["galaxusOrderLine", {}],
    ["galaxusExternalBuy", {}],
    ["shopifyOrder", { unique: [["orderName"]] }],
    ["shopifyFulfillmentRecord", {}],
    ["stockxOrderAlert", { unique: [["scope", "alertType", "refKey"]], nowColumns: ["sentAt"] }],
    ["savAction", {}],
    ["marketplaceReturn", {}],
    ["kickDBProduct", {}],
    ["kickDBVariant", {}],
    ["variantMapping", {}],
    ["supplierVariant", {}],
    ["stockXStatusEvent", { unique: [["orderMatchId", "milestoneKey"]] }],
  ];
  for (const [name, opts] of defs) t[name] = new Table(name, opts);

  const raw: { handler: ((sql: string, args: any[]) => any[]) | null } = { handler: null };
  const prisma: Record<string, any> = {
    ...t,
    $queryRawUnsafe: async (sql: string, ...args: any[]) => (raw.handler ? raw.handler(sql, args) : []),
    $queryRaw: async () => [],
  };
  return {
    prisma,
    tables: t,
    onRaw: (fn: (sql: string, args: any[]) => any[]) => {
      raw.handler = fn;
    },
    reset() {
      for (const table of Object.values(t)) table.rows = [];
      raw.handler = null;
      idSeq = 0;
      setNow(null);
    },
  };
}

/** One shared instance: vi.mock("@/app/lib/prisma") and the test file both import this module. */
export const mem = createMemoryPrisma();
