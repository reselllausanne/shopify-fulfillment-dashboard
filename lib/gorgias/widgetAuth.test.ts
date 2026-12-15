import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { widgetCaller, widgetToken } from "./widgetAuth";

const req = (auth?: string) => new NextRequest("http://local/api/gorgias/widget?email=a@b.ch", { headers: auth ? { authorization: auth } : {} });
const TOKEN = "0123456789abcdef0123456789abcdef";

describe("widgetCaller", () => {
  it("accepts Gorgias with the exact bearer token", async () => {
    expect(await widgetCaller(req(`Bearer ${TOKEN}`), { GORGIAS_WIDGET_TOKEN: TOKEN })).toEqual({ kind: "gorgias" });
  });
  it("refuses a wrong, missing or truncated token when there is no staff session", async () => {
    const env = { GORGIAS_WIDGET_TOKEN: TOKEN };
    expect(await widgetCaller(req(`Bearer ${TOKEN}x`), env)).toBeNull();
    expect(await widgetCaller(req(`Bearer ${TOKEN.slice(0, 20)}`), env)).toBeNull();
    expect(await widgetCaller(req(), env)).toBeNull();
  });
  it("ignores a token too short to be a secret", () => {
    expect(widgetToken({ GORGIAS_WIDGET_TOKEN: "short" })).toBeNull();
    expect(widgetToken({})).toBeNull();
    expect(widgetToken({ GORGIAS_WIDGET_TOKEN: TOKEN })).toBe(TOKEN);
  });
});
