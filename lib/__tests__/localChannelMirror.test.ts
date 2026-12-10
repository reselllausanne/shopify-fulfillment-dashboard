import { describe, expect, it } from "vitest";
import { isLocalDatabaseUrl, MIRROR_TABLES, mirrorChannelsOnce, transactionPoolerReason } from "@/lib/localChannelMirror";

describe("local channel mirror guards", () => {
  it("only a localhost database counts as local", () => {
    expect(isLocalDatabaseUrl("postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live")).toBe(true);
    expect(isLocalDatabaseUrl("postgresql://u:p@localhost/db")).toBe(true);
    expect(isLocalDatabaseUrl("postgresql://u:p@[::1]:5432/db")).toBe(true);
    expect(isLocalDatabaseUrl("postgresql://u:p@aws-0-eu.pooler.supabase.com:6543/postgres")).toBe(false);
    expect(isLocalDatabaseUrl("postgresql://u:p@127.0.0.1.evil.example/db")).toBe(false);
    expect(isLocalDatabaseUrl(undefined)).toBe(false);
  });

  it("never writes to a database that is not local", async () => {
    await expect(
      mirrorChannelsOnce({
        sourceUrl: "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live",
        targetUrl: "postgresql://u:p@aws-0-eu.pooler.supabase.com:6543/postgres",
        since: new Date(),
      }),
    ).rejects.toThrow(/not local/);
  });

  it("refuses to copy a database onto itself", async () => {
    const url = "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
    await expect(mirrorChannelsOnce({ sourceUrl: `${url}?schema=public`, targetUrl: url, since: new Date() })).rejects.toThrow(/same database/);
  });

  it("copies channel tables only, never the warehouse or the order book", () => {
    for (const t of MIRROR_TABLES) expect(t).not.toMatch(/^(Warehouse|OrderBook|Sav)/);
  });

  it("never reads through a transaction pooler: its read-only session would be handed to the production app", async () => {
    expect(transactionPoolerReason("postgresql://u:p@aws-1.pooler.supabase.com:6543/postgres?pgbouncer=true")).toMatch(/pgbouncer/);
    expect(transactionPoolerReason("postgresql://u:p@aws-1.pooler.supabase.com:6543/postgres")).toMatch(/6543/);
    expect(transactionPoolerReason("postgresql://u:p@aws-1.pooler.supabase.com:5432/postgres?sslmode=require")).toBeNull();
    await expect(
      mirrorChannelsOnce({
        sourceUrl: "postgresql://u:p@aws-1.pooler.supabase.com:6543/postgres?pgbouncer=true",
        targetUrl: "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live",
        since: new Date(),
      }),
    ).rejects.toThrow(/transaction pooler/);
  });
});
