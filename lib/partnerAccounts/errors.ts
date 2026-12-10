/** A refusal the caller can show as it is: stable code, HTTP status, French message. */
export class AccountError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown> | null;

  constructor(code: string, message: string, status = 400, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = "AccountError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isAccountError(err: unknown): err is AccountError {
  return err instanceof AccountError;
}

export const invalid = (message: string, code = "INVALID_INPUT") => new AccountError(code, message, 400);
export const conflict = (message: string, code = "CONFLICT", details: Record<string, unknown> | null = null) =>
  new AccountError(code, message, 409, details);
export const notFound = (message = "Introuvable.") => new AccountError("NOT_FOUND", message, 404);
export const forbidden = (message = "Action réservée au propriétaire du compte.", code = "FORBIDDEN") =>
  new AccountError(code, message, 403);
