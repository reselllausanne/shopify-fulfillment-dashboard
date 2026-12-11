import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import type { AccountsDb, Delegate } from "../types";

/** Field names of each model, read from prisma/schema.prisma: a query naming a field the schema lacks fails the test. */
const SCHEMA = readFileSync(path.resolve(__dirname, "../../../prisma/schema.prisma"), "utf8");
function modelFields(model: string): Set<string> {
  const match = new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(SCHEMA);
  if (!match) throw new Error(`fakeDb: model ${model} not found in schema.prisma`);
  const fields = new Set<string>();
  for (const line of match[1].split("\n")) {
    const m = /^\s{2}([a-zA-Z_][a-zA-Z0-9_]*)\s+\S/.exec(line);
    if (m && !line.trim().startsWith("@@") && !line.trim().startsWith("//")) fields.add(m[1]);
  }
  return fields;
}
const MODEL_OF: Record<string, string> = {
  partner: "Partner",
  partnerUser: "PartnerUser",
  partnerLoginAudit: "PartnerLoginAudit",
  partnerAuthToken: "PartnerAuthToken",
  partnerApplication: "PartnerApplication",
  partnerAgreementAcceptance: "PartnerAgreementAcceptance",
  warehouseDepositAgreement: "WarehouseDepositAgreement",
};

/**
 * In-memory stand-in for the Prisma client, just enough for the account services: equality, `equals` with
 * `mode: "insensitive"`, gt/gte/lt/lte, in, not, increment, relation selects on PartnerUser.partner, unique
 * constraints (P2002) and interactive transactions that roll back when the callback throws.
 */

type Row = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  partner: () => ({ active: true, contactEmail: null, contactName: null, defaultLeadTimeDays: null }),
  partnerUser: () => ({
    role: "partner",
    name: null,
    accountRole: "OWNER",
    status: "ACTIVE",
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    passwordChangedAt: null,
    sessionVersion: 0,
    notifyOnSale: true,
    notifyOnPayout: true,
  }),
  partnerLoginAudit: () => ({ reason: null, partnerUserId: null, partnerId: null, emailHash: null, userAgent: null }),
  partnerAuthToken: () => ({ usedAt: null, createdBy: null }),
  partnerApplication: () => ({
    companyName: null,
    note: null,
    status: "PENDING",
    userAgent: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    partnerId: null,
  }),
  partnerAgreementAcceptance: () => ({}),
  warehouseDepositAgreement: () => ({
    status: "DRAFT",
    saleAllowed: false,
    channels: [],
    pricingMode: "MANUAL",
    pricingFactor: null,
    pricingBasisIs: "UNCONFIRMED",
    commissionRate: null,
    fixedFee: null,
    currency: "CHF",
    validFrom: null,
    validTo: null,
    notes: null,
  }),
};

const UNIQUE: Record<string, string[][]> = {
  partner: [["key"]],
  partnerUser: [["email"]],
  partnerAuthToken: [["tokenHash"]],
  partnerAgreementAcceptance: [["partnerId", "agreementId"]],
  warehouseDepositAgreement: [["partnerId", "version"]],
};

const toTime = (v: unknown): number | null => (v instanceof Date ? v.getTime() : typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

function matchValue(actual: unknown, cond: any): boolean {
  if (cond === null) return actual === null || actual === undefined;
  if (cond instanceof Date) return toTime(actual) === cond.getTime();
  if (typeof cond === "object" && !Array.isArray(cond)) {
    for (const [op, expected] of Object.entries(cond)) {
      if (op === "mode") continue;
      if (op === "equals") {
        const insensitive = (cond as any).mode === "insensitive";
        if (insensitive && typeof actual === "string" && typeof expected === "string") {
          if (actual.toLowerCase() !== expected.toLowerCase()) return false;
        } else if (expected instanceof Date ? toTime(actual) !== expected.getTime() : actual !== expected) return false;
      } else if (op === "in") {
        if (!Array.isArray(expected) || !expected.includes(actual)) return false;
      } else if (op === "not") {
        if (matchValue(actual, expected)) return false;
      } else if (["gt", "gte", "lt", "lte"].includes(op)) {
        const a = toTime(actual);
        const e = toTime(expected);
        if (a === null || e === null) return false;
        if (op === "gt" && !(a > e)) return false;
        if (op === "gte" && !(a >= e)) return false;
        if (op === "lt" && !(a < e)) return false;
        if (op === "lte" && !(a <= e)) return false;
      } else {
        throw new Error(`fakeDb: unsupported operator ${op}`);
      }
    }
    return true;
  }
  return actual === cond;
}

export class FakeDb {
  tables: Record<string, Row[]> = {
    partner: [],
    partnerUser: [],
    partnerLoginAudit: [],
    partnerAuthToken: [],
    partnerApplication: [],
    partnerAgreementAcceptance: [],
    warehouseDepositAgreement: [],
  };
  rawCalls: string[] = [];
  /** Make the next lookups of a table throw (a table that does not exist yet). */
  failTables = new Set<string>();

  private flatten(where: any): Record<string, any> {
    const flat: Record<string, any> = {};
    for (const [k, v] of Object.entries(where ?? {})) {
      if (k === "partnerId_agreementId" || k === "partnerId_version") Object.assign(flat, v as object);
      else flat[k] = v;
    }
    return flat;
  }

  private matches(row: Row, where: any): boolean {
    return Object.entries(this.flatten(where)).every(([k, cond]) => matchValue(row[k], cond));
  }

  private project(table: string, row: Row, select?: Record<string, any>): Row {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [k, v] of Object.entries(select)) {
      if (!v) continue;
      if (k === "partner" && table === "partnerUser") {
        const partner = this.tables.partner.find((p) => p.id === row.partnerId) ?? null;
        out.partner = partner ? this.project("partner", partner, typeof v === "object" ? v.select : undefined) : null;
      } else out[k] = row[k];
    }
    return out;
  }

  private sorted(rows: Row[], orderBy: any): Row[] {
    const orders = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Record<string, "asc" | "desc">[];
    return [...rows].sort((a, b) => {
      for (const order of orders) {
        const [field, dir] = Object.entries(order)[0];
        const av = toTime(a[field]) ?? a[field];
        const bv = toTime(b[field]) ?? b[field];
        if (av === bv) continue;
        return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
      return 0;
    });
  }

  private fieldsCache = new Map<string, Set<string>>();

  private assertFields(table: string, label: string, obj: unknown) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    let fields = this.fieldsCache.get(table);
    if (!fields) {
      fields = modelFields(MODEL_OF[table]);
      this.fieldsCache.set(table, fields);
    }
    for (const key of Object.keys(obj as object)) {
      const compound = key.includes("_") && key.split("_").every((part) => fields!.has(part));
      if (!fields.has(key) && !compound) throw new Error(`fakeDb: ${MODEL_OF[table]}.${key} is not a field in schema.prisma (${label})`);
    }
  }

  private guard(table: string, args?: Row) {
    if (this.failTables.has(table)) throw new Error(`relation "${table}" does not exist`);
    if (args) {
      this.assertFields(table, "where", args.where);
      this.assertFields(table, "data", args.data);
      this.assertFields(table, "select", args.select);
      const orders = Array.isArray(args.orderBy) ? args.orderBy : args.orderBy ? [args.orderBy] : [];
      orders.forEach((o: unknown) => this.assertFields(table, "orderBy", o));
    }
  }

  private applyData(row: Row, data: Row) {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "increment" in v) row[k] = (row[k] ?? 0) + (v as any).increment;
      else row[k] = v;
    }
  }

  private checkUnique(table: string, row: Row, ignore?: Row) {
    for (const cols of UNIQUE[table] ?? []) {
      const clash = this.tables[table].find((other) => other !== ignore && cols.every((c) => other[c] === row[c]));
      if (clash) throw Object.assign(new Error(`Unique constraint failed on ${cols.join(",")}`), { code: "P2002" });
    }
  }

  private delegate(table: string): Delegate {
    const rows = () => this.tables[table];
    return {
      findUnique: async (args) => {
        this.guard(table, args);
        const row = rows().find((r) => this.matches(r, args.where));
        return row ? this.project(table, row, args.select) : null;
      },
      findFirst: async (args) => {
        this.guard(table, args);
        const found = this.sorted(rows().filter((r) => this.matches(r, args.where)), args.orderBy)[0];
        return found ? this.project(table, found, args.select) : null;
      },
      findMany: async (args = {}) => {
        this.guard(table, args);
        let found = this.sorted(rows().filter((r) => this.matches(r, args.where)), args.orderBy);
        if (typeof args.take === "number") found = found.slice(0, args.take);
        return found.map((r) => this.project(table, r, args.select));
      },
      create: async (args) => {
        this.guard(table, args);
        const row: Row = { id: randomUUID(), createdAt: new Date(), ...(DEFAULTS[table]?.() ?? {}), ...args.data };
        this.checkUnique(table, row);
        rows().push(row);
        return this.project(table, row, args.select);
      },
      update: async (args) => {
        this.guard(table, args);
        const row = rows().find((r) => this.matches(r, args.where));
        if (!row) throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
        this.applyData(row, args.data);
        return this.project(table, row, args.select);
      },
      updateMany: async (args) => {
        this.guard(table, args);
        const found = rows().filter((r) => this.matches(r, args.where));
        found.forEach((r) => this.applyData(r, args.data));
        return { count: found.length };
      },
      delete: async (args) => {
        this.guard(table, args);
        const index = rows().findIndex((r) => this.matches(r, args.where));
        if (index < 0) throw Object.assign(new Error("Record to delete does not exist."), { code: "P2025" });
        return rows().splice(index, 1)[0];
      },
      deleteMany: async (args) => {
        this.guard(table, args);
        const keep = rows().filter((r) => !this.matches(r, args.where));
        const count = rows().length - keep.length;
        this.tables[table] = keep;
        return { count };
      },
      count: async (args = {}) => {
        this.guard(table, args);
        return rows().filter((r) => this.matches(r, args.where)).length;
      },
    };
  }

  get partner() { return this.delegate("partner"); }
  get partnerUser() { return this.delegate("partnerUser"); }
  get partnerLoginAudit() { return this.delegate("partnerLoginAudit"); }
  get partnerAuthToken() { return this.delegate("partnerAuthToken"); }
  get partnerApplication() { return this.delegate("partnerApplication"); }
  get partnerAgreementAcceptance() { return this.delegate("partnerAgreementAcceptance"); }
  get warehouseDepositAgreement() { return this.delegate("warehouseDepositAgreement"); }

  async $executeRawUnsafe(sql: string): Promise<number> {
    this.rawCalls.push(sql);
    return 1;
  }

  private txQueue: Promise<unknown> = Promise.resolve();

  /** Transactions run one after the other (a real database serializes writers on the same rows). */
  async $transaction<T>(fn: (tx: AccountsDb) => Promise<T>): Promise<T> {
    const run = this.txQueue.then(() => this.runTransaction(fn));
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  private async runTransaction<T>(fn: (tx: AccountsDb) => Promise<T>): Promise<T> {
    const snapshot = JSON.parse(JSON.stringify(this.tables), (_k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? new Date(v) : v));
    try {
      return await fn(this as unknown as AccountsDb);
    } catch (err) {
      this.tables = snapshot;
      throw err;
    }
  }

  // ---- test helpers ----

  as(): AccountsDb {
    return this as unknown as AccountsDb;
  }

  addPartner(key: string, extra: Row = {}): Row {
    const row = { id: randomUUID(), key, name: extra.name ?? key, createdAt: new Date(), ...DEFAULTS.partner(), ...extra };
    this.tables.partner.push(row);
    return row;
  }

  addUser(partnerId: string, email: string, extra: Row = {}): Row {
    const row = { id: randomUUID(), partnerId, email, passwordHash: "x", createdAt: new Date(), ...DEFAULTS.partnerUser(), ...extra };
    this.tables.partnerUser.push(row);
    return row;
  }

  addAgreement(partnerId: string, version: number, extra: Row = {}): Row {
    const row = { id: randomUUID(), partnerId, version, createdAt: new Date(), ...DEFAULTS.warehouseDepositAgreement(), status: "ACTIVE", ...extra };
    this.tables.warehouseDepositAgreement.push(row);
    return row;
  }
}
