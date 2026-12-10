/**
 * Partner accounts: shared types, constants and the narrow database interface the services use.
 *
 * The services take the database as a parameter (`AccountsDb`) so unit tests pass a mock and nothing here needs
 * a generated client for the new tables.
 */

export type AccountRole = "OWNER" | "MEMBER";
export type AccountStatus = "INVITED" | "ACTIVE" | "DISABLED";

export const ACCOUNT_ROLES: readonly AccountRole[] = ["OWNER", "MEMBER"];

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** 5 failed attempts for one email in the window answer 429. */
export const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
/** One address may try several accounts (an office shares one IP): a wider cap. */
export const LOGIN_MAX_FAILURES_PER_IP = 10;
/** Consecutive bad passwords on one account before it is locked. */
export const LOCKOUT_THRESHOLD = 10;
export const LOCKOUT_MS = 30 * 60 * 1000;

export const RESET_MAX_PER_EMAIL = 5;
export const RESET_MAX_PER_IP = 10;
export const SET_PASSWORD_MAX_FAILURES_PER_IP = 10;

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
export const RESET_TTL_MS = 60 * 60 * 1000;

export const APPLICATION_MAX_PER_IP_PER_HOUR = 5;
export const MAX_USERS_PER_PARTNER = 25;

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

type Row = Record<string, any>;

/** The subset of a Prisma delegate the services call. */
export type Delegate = {
  findUnique(args: any): Promise<Row | null>;
  findFirst(args: any): Promise<Row | null>;
  findMany(args?: any): Promise<Row[]>;
  create(args: any): Promise<Row>;
  update(args: any): Promise<Row>;
  updateMany(args: any): Promise<{ count: number }>;
  delete(args: any): Promise<Row>;
  deleteMany(args: any): Promise<{ count: number }>;
  count(args?: any): Promise<number>;
};

export type AccountsDb = {
  partner: Delegate;
  partnerUser: Delegate;
  partnerLoginAudit: Delegate;
  partnerAuthToken: Delegate;
  partnerApplication: Delegate;
  partnerAgreementAcceptance: Delegate;
  warehouseDepositAgreement: Delegate;
  $transaction<T>(fn: (tx: AccountsDb) => Promise<T>): Promise<T>;
  $executeRawUnsafe(sql: string): Promise<number>;
};

/** Application Prisma client (lazy import: pure helpers and tests never open a connection). */
export async function getAccountsDb(): Promise<AccountsDb> {
  const mod = await import("@/app/lib/prisma");
  return mod.prisma as unknown as AccountsDb;
}

export type RequestMeta = {
  ip: string;
  userAgent: string | null;
};

export type SessionUser = {
  partnerId: string;
  partnerKey: string;
  userId: string;
  userRole: AccountRole;
};
