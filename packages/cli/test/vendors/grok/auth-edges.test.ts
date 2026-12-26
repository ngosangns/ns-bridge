import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_OIDC_ISSUER,
  DEFAULT_TOKEN_ENDPOINT,
  grokAuthCandidates,
  loadGrokAccess,
  pickGrokAccount,
  refreshGrokAccess,
  resetGrokAuthCacheForTests,
  resolveTokenEndpoint,
  storeRefreshedToken,
  tokenExpiresSoon,
  tokenStillValid,
} from "../../../src/vendors/grok/auth.js";
import { GrokAuthError } from "../../../src/vendors/grok/errors.js";

const dirs: string[] = [];
afterEach(async () => {
  resetGrokAuthCacheForTests();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function authFile(contents: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "grok-auth-edges-"));
  dirs.push(dir);
  const path = join(dir, "auth.json");
  await writeFile(path, typeof contents === "string" ? contents : JSON.stringify(contents));
  return path;
}

describe("Grok auth pure helpers", () => {
  it("lists candidate auth paths in priority order and ignores blank overrides", () => {
    expect(grokAuthCandidates({}, "/home/u")).toEqual([
      "/home/u/.grok/auth.json",
      "/workspace/.provider-creds/grok/auth.json",
    ]);
    expect(grokAuthCandidates({ GROK_AUTH_PATH: "  /custom/auth.json  " }, "/home/u")[0]).toBe("/custom/auth.json");
    expect(grokAuthCandidates({ GROK_AUTH_PATH: "   " }, "/home/u")).toHaveLength(2);
  });

  it("picks the best account and returns undefined when nothing is usable", () => {
    expect(pickGrokAccount({})).toBeUndefined();
    expect(pickGrokAccount({ junk: { note: "x" }, bad: null })).toBeUndefined();
    expect(pickGrokAccount({ a: { key: "only-key" } })).toEqual({ key: "a", account: { key: "only-key" } });
    // auth.x.ai without both tokens falls through to the first complete account.
    expect(
      pickGrokAccount({
        "https://auth.x.ai::c": { key: "half" },
        "https://other::c": { key: "k1", refresh_token: "r1" },
      })?.key,
    ).toBe("https://other::c");
    expect(
      pickGrokAccount({
        "https://auth.x.ai::c": { key: "k", refresh_token: "r" },
        "https://other::c": { key: "k2", refresh_token: "r2" },
      })?.key,
    ).toBe("https://auth.x.ai::c");
    expect(pickGrokAccount({ "https://auth.x.ai::c": { refresh_token: "r" }, x: { key: "k" } })?.key).toBe("x");
  });

  it("decides expiry, still-valid and skew boundaries", () => {
    const now = Date.parse("2026-10-20T00:00:00.000Z");
    expect(tokenExpiresSoon(undefined, now)).toBe(false);
    expect(tokenExpiresSoon("not-a-date", now)).toBe(false);
    expect(tokenExpiresSoon("2026-10-20T00:01:00.000Z", now)).toBe(true);
    expect(tokenExpiresSoon("2026-10-20T00:01:00.001Z", now)).toBe(false);
    expect(tokenExpiresSoon("2026-10-20T00:01:00.001Z", now, 60_001)).toBe(true);
    expect(tokenExpiresSoon("2026-10-20T00:02:00.000Z", now)).toBe(false);
    expect(tokenStillValid(undefined, now)).toBe(true);
    expect(tokenStillValid("", now)).toBe(true);
    expect(tokenStillValid("bad", now)).toBe(false);
    expect(tokenStillValid("2026-10-20T00:00:00.001Z", now)).toBe(true);
    expect(tokenStillValid("2026-10-20T00:00:00.000Z", now)).toBe(false);
  });

  it("resolves token endpoints with caching and rejects bad discovery documents", async () => {
    expect(await resolveTokenEndpoint(DEFAULT_OIDC_ISSUER, async () => new Response("no"))).toBe(
      DEFAULT_TOKEN_ENDPOINT,
    );
    expect(await resolveTokenEndpoint(`${DEFAULT_OIDC_ISSUER}/`, async () => new Response("no"))).toBe(
      DEFAULT_TOKEN_ENDPOINT,
    );
    let calls = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      calls += 1;
      expect(String(url)).toBe("https://issuer.example/.well-known/openid-configuration");
      return Response.json({ token_endpoint: "https://issuer.example/token" });
    }) as typeof fetch;
    expect(await resolveTokenEndpoint("https://issuer.example/", fetchImpl)).toBe("https://issuer.example/token");
    expect(await resolveTokenEndpoint("https://issuer.example", fetchImpl)).toBe("https://issuer.example/token");
    expect(calls).toBe(1);
    await expect(
      resolveTokenEndpoint("https://bad.example", async () => new Response("no", { status: 500 })),
    ).rejects.toBeInstanceOf(GrokAuthError);
    await expect(resolveTokenEndpoint("https://empty.example", async () => Response.json({}))).rejects.toBeInstanceOf(
      GrokAuthError,
    );
  });

  it("refreshes through discovery or the default endpoint and validates the response", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("openid-configuration")) {
        return Response.json({ token_endpoint: "https://issuer.example/oauth/token" });
      }
      return Response.json({ access_token: "new-token", refresh_token: "new-refresh", expires_in: 1800 });
    }) as typeof fetch;
    const ok = await refreshGrokAccess({
      refreshToken: "old-refresh",
      clientId: "client",
      issuer: "https://issuer.example",
      fetchImpl,
    });
    expect(ok).toEqual({ accessToken: "new-token", refreshToken: "new-refresh", expiresIn: 1800 });
    expect(calls[1]!.url).toBe("https://issuer.example/oauth/token");
    expect(String(calls[1]!.init!.body)).toContain("refresh_token=old-refresh");
    expect(calls[1]!.init!.signal).toBeInstanceOf(AbortSignal);

    const fallback = await refreshGrokAccess({
      refreshToken: "r",
      clientId: "c",
      fetchImpl: (async () => Response.json({ access_token: "a", expires_in: 0 })) as typeof fetch,
    });
    expect(fallback.expiresIn).toBe(3600);
    const badExpiry = await refreshGrokAccess({
      refreshToken: "r",
      clientId: "c",
      fetchImpl: (async () => Response.json({ access_token: "a", expires_in: -5 })) as typeof fetch,
    });
    expect(badExpiry.expiresIn).toBe(3600);
    await expect(
      refreshGrokAccess({
        refreshToken: "r",
        clientId: "c",
        fetchImpl: (async () => Response.json({ refresh_token: "only" })) as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GrokAuthError);
    await expect(
      refreshGrokAccess({
        refreshToken: "r",
        clientId: "c",
        fetchImpl: (async () => new Response("no", { status: 401 })) as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(GrokAuthError);
  });

  it("stores refreshed tokens only when the record still matches and reports skipped states", async () => {
    const path = await authFile({
      "https://auth.x.ai::c": { key: "old", refresh_token: "r1", expires_at: "old", note: "keep" },
      other: { note: "not-an-account" },
    });
    await expect(storeRefreshedToken(path, "missing", "r1", { accessToken: "new", expiresAt: "exp" })).resolves.toBe(
      "skipped",
    );
    await expect(storeRefreshedToken(path, "other", "r1", { accessToken: "new", expiresAt: "exp" })).resolves.toBe(
      "skipped",
    );
    await expect(
      storeRefreshedToken(path, "https://auth.x.ai::c", "different", { accessToken: "new", expiresAt: "exp" }),
    ).resolves.toBe("skipped");
    await expect(
      storeRefreshedToken(path, "https://auth.x.ai::c", "r1", {
        accessToken: "new",
        refreshToken: "r2",
        expiresAt: "exp",
      }),
    ).resolves.toBe("stored");
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved["https://auth.x.ai::c"]).toMatchObject({
      key: "new",
      refresh_token: "r2",
      expires_at: "exp",
      note: "keep",
    });
    await expect(
      storeRefreshedToken(path, "https://auth.x.ai::c", "r2", { accessToken: "newer", expiresAt: "exp2" }),
    ).resolves.toBe("stored");
    expect(JSON.parse(await readFile(path, "utf8"))["https://auth.x.ai::c"].refresh_token).toBe("r2");
    await expect(
      storeRefreshedToken(join(path, "missing.json"), "k", "r", { accessToken: "n", expiresAt: "e" }),
    ).rejects.toBeInstanceOf(GrokAuthError);
    const bad = await authFile("[1,2]");
    await expect(storeRefreshedToken(bad, "k", "r", { accessToken: "n", expiresAt: "e" })).rejects.toBeInstanceOf(
      GrokAuthError,
    );
  });

  it("refuses missing/corrupt files and accounts without a key or refresh path", async () => {
    await expect(
      loadGrokAccess({ authPath: join(tmpdir(), "definitely-missing-grok-auth.json") }),
    ).rejects.toBeInstanceOf(GrokAuthError);
    const corrupt = await authFile("{broken");
    await expect(loadGrokAccess({ authPath: corrupt })).rejects.toBeInstanceOf(GrokAuthError);
    const array = await authFile("[]");
    await expect(loadGrokAccess({ authPath: array })).rejects.toBeInstanceOf(GrokAuthError);
    const noKey = await authFile({ x: { refresh_token: "r" } });
    await expect(loadGrokAccess({ authPath: noKey })).rejects.toBeInstanceOf(GrokAuthError);
    const expiredNoRefresh = await authFile({ x: { key: "old", expires_at: "2020-01-01T00:00:00Z" } });
    await expect(loadGrokAccess({ authPath: expiredNoRefresh })).rejects.toBeInstanceOf(GrokAuthError);
    // A token near expiry but still valid is returned when it cannot be refreshed.
    const nearValid = await authFile({ x: { key: "still", expires_at: "2026-10-20T00:00:30Z" } });
    expect(await loadGrokAccess({ authPath: nearValid, now: Date.parse("2026-10-20T00:00:00Z") })).toEqual({
      accessToken: "still",
    });
  });

  it("uses a key-only account when its expiry is absent and handles skipped refresh writes", async () => {
    const noExpiry = await authFile({ x: { key: "key-only" } });
    expect(await loadGrokAccess({ authPath: noExpiry, now: 1 })).toEqual({ accessToken: "key-only" });

    // Another process replaces the record while this one refreshes -> skipped, read latest key.
    const path = await authFile({
      "https://auth.x.ai::c": {
        key: "old",
        refresh_token: "r1",
        expires_at: "2020-01-01T00:00:00Z",
        oidc_client_id: "cid",
      },
    });
    const fetchImpl = (async () => {
      await writeFile(
        path,
        JSON.stringify({
          "https://auth.x.ai::c": {
            key: "from-other-process",
            refresh_token: "r1-new",
            expires_at: "2099-01-01T00:00:00Z",
            oidc_client_id: "cid",
          },
        }),
      );
      return Response.json({ access_token: "new", refresh_token: "r1-new", expires_in: 3600 });
    }) as typeof fetch;
    expect(
      await loadGrokAccess({
        authPath: path,
        now: Date.parse("2026-10-20T00:00:00Z"),
        fetchImpl,
      }),
    ).toEqual({ accessToken: "from-other-process" });
  });
});
