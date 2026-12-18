import type { WarehouseConn } from "./db";
import { conflict } from "./errors";
import type { ActorContext } from "./types";

/**
 * The door (departure scan) lives outside the warehouse module: it reads the carrier's tracking table and the
 * order book. The module only exposes the routes; the handlers are plugged in from outside
 * (app/api/warehouse/[...path]/route.ts), like the return task opener. Without them the routes say so.
 */
export type DepartureHandlers = {
  scan: (conn: WarehouseConn, input: { code: string }, ctx: ActorContext) => Promise<unknown>;
  board: () => Promise<unknown>;
};

let handlers: DepartureHandlers | null = null;

export function setDepartureHandlers(h: DepartureHandlers | null): void {
  handlers = h;
}

function need(): DepartureHandlers {
  if (!handlers) throw conflict("NOT_FOUND", "Le scan de départ n'est pas branché sur ce serveur.");
  return handlers;
}

export const departure = {
  scan: (conn: WarehouseConn, input: { code: string }, ctx: ActorContext) => need().scan(conn, input, ctx),
  board: () => need().board(),
};
