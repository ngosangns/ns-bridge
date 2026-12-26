import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  credentialsFromToken,
  type DevinCredentials,
  exchangeDevinCliToken,
  isDevinApiKey,
  isExpired,
  loginDevinWithPkce,
  refreshDevinToken,
} from "../../../src/vendors/devin/oauth.js";
import { DEVIN_MANAGEMENT_BASE_URL } from "../../../src/vendors/devin/wire.js";

const DAY = 24 * 60 * 60 * 1000;
afterEach(() => vi.unstubAllGlobals());

function jwtWithPayload(payload: unknown): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

function creds(overrides: Partial<DevinCredentials> = {}): DevinCredentials {
  return {
    access: "tok",
    refresh: "tok",
    expires: Date.now() + DAY,
    authMethod: "oauth",
    ...overrides,
  };
}

describe("Devin credentials and OAuth helpers", () => {
  it("classifies API keys and wraps tokens with JWT or fallback expiry", () => {
    expect(isDevinApiKey("cog_abc")).toBe(true);
    expect(isDevinApiKey("devin-session-token$abc")).toBe(false);

    const api = credentialsFromToken("cog_key");
    expect(api.authMethod).toBe("apikey");
    expect(api.access).toBe("cog_key");
    expect(api.expires).toBeGreaterThan(Date.now() + 300 * DAY);

    const futureExp = Math.floor((Date.now() + 10 * DAY) / 1000);
    const jwt = credentialsFromToken(jwtWithPayload({ exp: futureExp }));
    expect(jwt.authMethod).toBe("oauth");
    expect(jwt.expires).toBe(futureExp * 1000 - 5 * 60 * 1000);

    const fallback = credentialsFromToken("not-a-jwt");
    expect(fallback.expires).toBeGreaterThan(Date.now() + 300 * DAY);
    expect(credentialsFromToken("a.%%%not-json.sig").expires).toBeGreaterThan(Date.now() + 300 * DAY);
    expect(
      credentialsFromToken("a." + Buffer.from(JSON.stringify({ exp: "soon" })).toString("base64url") + ".s").expires,
    ).toBeGreaterThan(Date.now() + 300 * DAY);
    expect(
      credentialsFromToken("a." + Buffer.from(JSON.stringify({ exp: Infinity })).toString("base64url") + ".s").expires,
    ).toBeGreaterThan(Date.now() + 300 * DAY);
    expect(credentialsFromToken("a." + Buffer.from("[1,2]").toString("base64url") + ".s").expires).toBeGreaterThan(
      Date.now() + 300 * DAY,
    );
  });

  it("reports expiry and only refreshes by failing for expired OAuth sessions", async () => {
    expect(isExpired(creds({ expires: Date.now() - 1 }))).toBe(true);
    expect(isExpired(creds({ expires: Date.now() + 60_000 }))).toBe(false);
    const api = creds({ authMethod: "apikey", expires: Date.now() - 1 });
    expect(await refreshDevinToken(api)).toBe(api);
    const live = creds();
    expect(await refreshDevinToken(live)).toBe(live);
    await expect(refreshDevinToken(creds({ expires: Date.now() - 1 }))).rejects.toThrow(/Sign in again/);
  });

  it("exchanges an authorization code and reports HTTP or empty-token failures", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(`${DEVIN_MANAGEMENT_BASE_URL}/auth/cli/token`);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ code: "code-1", code_verifier: "verifier-1" });
      return Response.json({ token: "devin-session-token$new" });
    });
    expect(await exchangeDevinCliToken("code-1", "verifier-1", fetchMock as any)).toBe("devin-session-token$new");

    const rejected = vi.fn(async () => new Response("bad code", { status: 400 }));
    await expect(exchangeDevinCliToken("c", "v", rejected as any)).rejects.toThrow(/400 bad code/);

    const empty = vi.fn(async () => Response.json({ token: "" }));
    await expect(exchangeDevinCliToken("c", "v", empty as any)).rejects.toThrow(/empty token/);
    const missing = vi.fn(async () => Response.json({ nope: 1 }));
    await expect(exchangeDevinCliToken("c", "v", missing as any)).rejects.toThrow(/empty token/);
  });
});

describe("Devin PKCE browser login on loopback", () => {
  it("opens the auth URL, accepts the callback and exchanges code+verifier for a token", async () => {
    const realFetch = globalThis.fetch;
    let authUrl = "";
    const tokenBodies: any[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith(DEVIN_MANAGEMENT_BASE_URL)) {
        tokenBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ token: "devin-session-token$pkce" });
      }
      return realFetch(input, init);
    });
    const progress: string[] = [];
    const pending = loginDevinWithPkce({
      timeoutMs: 4000,
      onAuthUrl: (url) => {
        authUrl = url;
      },
      onProgress: (message) => progress.push(message),
    });
    await vi.waitFor(() => expect(authUrl).toContain("/auth/cli/continue?"));
    const url = new URL(authUrl);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:59653/callback");
    expect(url.searchParams.get("prompt")).toBe("select_account");
    const state = url.searchParams.get("state")!;
    const challenge = url.searchParams.get("code_challenge")!;
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(state.length).toBeGreaterThan(10);

    const notFound = await realFetch("http://127.0.0.1:59653/not-callback");
    expect(notFound.status).toBe(404);
    const callback = await realFetch(`http://127.0.0.1:59653/callback?code=code-1&state=${encodeURIComponent(state)}`);
    expect(await callback.text()).toContain("Devin login complete");
    const credentials = await pending;
    expect(credentials).toMatchObject({
      access: "devin-session-token$pkce",
      refresh: "devin-session-token$pkce",
      authMethod: "oauth",
    });
    expect(progress).toEqual(["Exchanging authorization code..."]);
    expect(tokenBodies).toHaveLength(1);
    const verifier = tokenBodies[0].code_verifier as string;
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    expect(challenge).toBe(expectedChallenge);
  });

  it("rejects a callback with the wrong state and reports an error page", async () => {
    const realFetch = globalThis.fetch;
    let authUrl = "";
    const pending = loginDevinWithPkce({
      timeoutMs: 4000,
      onAuthUrl: (url) => {
        authUrl = url;
      },
    });
    await vi.waitFor(() => expect(authUrl).not.toBe(""));
    expect(new URL(authUrl).searchParams.get("state")).toBeTruthy();
    const rejection = expect(pending).rejects.toThrow(/mismatched state/);
    const bad = await realFetch("http://127.0.0.1:59653/callback?code=code-1&state=wrong");
    expect(await bad.text()).toContain("Devin login failed");
    await rejection;
  });
});
