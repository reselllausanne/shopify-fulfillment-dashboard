import { afterEach, describe, expect, it, vi } from "vitest";

const { close } = vi.hoisted(() => ({ close: vi.fn() }));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    connect() {
      return new Promise(() => undefined); // Gmail never answers
    }
    close() {
      close();
    }
    logout() {
      return Promise.resolve();
    }
  },
}));

import { findStockxConfirmationMail } from "./gmailConfirmation";

describe("the Gmail proof never freezes the buyer", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    close.mockReset();
  });

  it("a server that never answers gives 'unavailable' at the deadline and drops the socket", async () => {
    vi.stubEnv("STOCKX_OTP_IMAP_USER", "buyer@example.test");
    vi.stubEnv("STOCKX_OTP_IMAP_PASSWORD", "x");
    const proof = await findStockxConfirmationMail("Nike Lunar Force 1 High Duckboot (41)", Date.now(), 30);
    expect(proof).toEqual({ kind: "unavailable", detail: expect.stringMatching(/imap timeout/) });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
